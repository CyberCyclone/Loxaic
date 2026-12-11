import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShell } from '@/components/shell/AppShell';
import { getExecutorRepos } from '@loxaic/api-client';
import { SearchPicker } from '@/components/agent/SearchPicker';
import {
  askMachine,
  asksAgainOnReconnect,
  branchPickerItems,
  confirmBlockedReason,
  deviceRepoWorkspace,
  listPins,
  MACHINE_UNASKED,
  MACHINE_WAIT_MS,
  machineAnswered,
  machineRepoView,
  makesBranch,
  type MachineRepos,
  repoPickerItems,
  type RepoTarget,
} from '@/lib/deviceRepo';
import type { DeviceRepo } from '@loxaic/api-client';
import { describeRequestError, useServerReachable } from '@/lib/connection';
import { Check, Server, Laptop, Monitor, FolderGit2, FolderOpen, FolderPlus, ShieldOff, Container, Layers, X } from 'lucide-react-native';
import {
  Modal,
  ModalBackdrop,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalFooter,
  ModalCloseButton,
} from '@/components/ui/modal';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Heading } from '@/components/ui/heading';
import { Input, InputField } from '@/components/ui/input';
import { Button, ButtonText } from '@/components/ui/button';
import { Pressable } from '@/components/ui/pressable';
import { Icon, CloseIcon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import {
  getCluster,
  getExecutors,
  getGithubBranches,
  getGithubConnection,
  getGithubRepos,
  getImageChoices,
  isUnreachableError,
  type ConfigResponse,
  type ExecutorView,
  type GithubRepo,
  type ImageChoice,
} from '@loxaic/api-client';
import { chooserImages } from '@/lib/customImages';
import type { WorkspaceChoice } from '@/lib/types';
import { describeRetention } from '@/lib/retention';
import { useLocalExecutor } from '@/hooks/useLocalExecutor';

interface WorkspaceChooserProps {
  open: boolean;
  onClose: () => void;
  value: WorkspaceChoice;
  onChange: (choice: WorkspaceChoice) => void;
  /** From /v1/config — decides whether GitHub is offered at all. */
  config: ConfigResponse | null;
  /** The signed-in token, gating the authenticated fetches. */
  token: string | null;
}

type Where = 'remote' | 'local';
type Source = 'scratch' | 'github';

/** How long to wait for the server to learn about a folder just picked
 * here: the desktop tells the executor, the executor tells the server, and
 * only then will the server accept a workspace in it. */
const ROOT_SYNC_TIMEOUT_MS = 5_000;

/**
 * Where the next agent conversation runs, and what is in it.
 *
 * Two questions, asked in order. *Where* is the machine — this server, or
 * one of the user's own machines with the desktop app open. *Source* is
 * what the working directory starts as — empty, or a clone of one of their
 * GitHub repos — and only applies to the server: a local workspace *is* a
 * folder they already have. The choice is made before the first message
 * and fixed for the life of the conversation, because the agent's system
 * prompt is derived from it.
 *
 * GitHub is refused, with the reason, rather than hidden when it cannot
 * work: a clone needs a network the sandbox does not have unless an admin
 * enabled it, and a coding agent that cannot `npm install` is not one.
 * Local is refused the same way — no desktop app, not signed in there, the
 * executor still connecting — so the fix is always on screen.
 *
 * Folders on this machine come from the OS's own folder dialog and nowhere
 * else: there is no text field for a path anywhere in here, and folders on
 * the user's *other* machines can only be chosen from what those machines
 * announced. A server (or a page) cannot point the desktop at a folder.
 */
export function WorkspaceChooser({ open, onClose, value, onChange, config, token }: WorkspaceChooserProps) {
  const shell = useShell();
  const local = useLocalExecutor();
  const [where, setWhere] = useState<Where>(value.kind === 'local' ? 'local' : 'remote');
  const [source, setSource] = useState<Source>(value.kind === 'github' ? 'github' : 'scratch');
  const [hostName, setHostName] = useState<string | null>(null);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [repos, setRepos] = useState<GithubRepo[]>([]);
  const [reposLoading, setReposLoading] = useState(false);
  // Why the repositories could not be listed; null when they were (or are
  // being). Never shown as "none found".
  const [reposError, setReposError] = useState<string | null>(null);
  const [reposAsk, setReposAsk] = useState(0);
  const [repo, setRepo] = useState<GithubRepo | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [baseBranch, setBaseBranch] = useState<string>('');
  const [branchName, setBranchName] = useState<string>('');
  const [executors, setExecutors] = useState<ExecutorView[]>([]);
  const [executorId, setExecutorId] = useState<string | null>(value.kind === 'local' ? value.executorId : null);
  const [localPath, setLocalPath] = useState<string | null>(value.kind === 'local' ? value.path : null);
  // A new folder made in the machine's Loxaic folder (named by the server).
  const [newFolder, setNewFolder] = useState(value.kind === 'local' && value.newFolder === true);
  // A GitHub repository on that machine, and where it goes: 'new' for a new
  // clone, a new worktree of a clone already there, or that clone as it is.
  const [deviceRepo, setDeviceRepo] = useState(value.kind === 'local' && value.github !== undefined);
  // The clones in that machine's Loxaic folder, asked once the repository
  // option is chosen, and again on each repository picked, on "Try again"
  // and when the server is back after a failed ask (`machineAsk`).
  const [machineRepos, setMachineRepos] = useState<MachineRepos>(MACHINE_UNASKED);
  const [machineAsk, setMachineAsk] = useState(0);
  // The first answer has been waited for long enough: the list shows anyway.
  const [machineWaitedOut, setMachineWaitedOut] = useState(false);
  const reachable = useServerReachable();
  const [branchesLoading, setBranchesLoading] = useState(false);
  // The repository and branch pickers: open shows their search and list.
  const [repoPickerOpen, setRepoPickerOpen] = useState(true);
  const [basePickerOpen, setBasePickerOpen] = useState(false);
  const [repoTarget, setRepoTarget] = useState<RepoTarget | null>(null);
  const [isolation, setIsolation] = useState<'direct' | 'container'>(value.kind === 'local' ? value.isolation : 'direct');
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  // Custom images (#253): what this person may choose, and which one is.
  // Null while loading; see chooserImages for what each state offers.
  const [imageChoices, setImageChoices] = useState<ImageChoice[] | null>(null);
  const [imageChoicesFailed, setImageChoicesFailed] = useState(false);
  const [imageId, setImageId] = useState<string | null>(value.kind !== 'local' ? (value.image?.id ?? null) : null);

  const allowNetwork = config?.sandbox.allowNetwork ?? false;
  const sandboxAvailable = config?.sandbox.available ?? false;

  // The last list that loaded. A failed load keeps it: this runs on open, on
  // the executor coming online, and repeatedly while a folder is being
  // picked, and treating one blip as "no machines" reset the machine and the
  // folder the user had already chosen, with nothing on screen to say why.
  const executorsRef = useRef<ExecutorView[]>([]);
  const loadExecutors = useCallback(async () => {
    try {
      const list = await getExecutors();
      executorsRef.current = list;
      setExecutors(list);
      return list;
    } catch {
      return executorsRef.current;
    }
  }, []);

  // Reset to the current value each time it opens, and refresh what it
  // depends on: which host this is, whether GitHub is connected, and which
  // of the user's machines are connected.
  useEffect(() => {
    if (!open || !token) return;
    setPickError(null);
    // The repo half resets too. Leaving it meant the previous conversation's
    // repo came up already checked with its branch name still in the input —
    // confirmable without ever being chosen this time — and because the
    // branch generator keys on `repo`, a second conversation on the same repo
    // got the *identical* `loxaic/<suffix>` and its `checkout -b` failed.
    setRepo(null);
    setRepoPickerOpen(true);
    setBasePickerOpen(false);
    setBranches([]);
    setBranchError(null);
    setBaseBranch('');
    setBranchName('');
    setWhere(value.kind === 'local' ? 'local' : 'remote');
    setSource(value.kind === 'github' ? 'github' : 'scratch');
    setNewFolder(value.kind === 'local' && value.newFolder === true);
    // A repository on a machine stays chosen as a repository, and is asked
    // for again like a remote one: confirming without it would quietly turn
    // the clone into an empty folder.
    setDeviceRepo(value.kind === 'local' && value.github !== undefined);
    setMachineRepos(MACHINE_UNASKED);
    setRepoTarget(null);
    setImageId(value.kind !== 'local' ? (value.image?.id ?? null) : null);
    getCluster()
      .then((c) => { setHostName(c?.hosts.find((h) => h.self)?.name ?? null); })
      .catch(() => { setHostName(null); });
    // Unknown, not "not connected", when the question could not be asked: the
    // server being unreachable used to read as "GitHub is not connected".
    getGithubConnection()
      .then((c) => { setConnected(c !== null); })
      .catch((err: unknown) => { setConnected(isUnreachableError(err) ? null : false); });
    void loadExecutors();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, token]);

  // The images on offer: asked when the dialog opens, and again when the
  // server's config lands, which on a cold start can be after it opened.
  // Only asked when the server may offer any.
  const imagePolicy = config?.sandbox.customImages;
  const imagesBlocked = config?.sandbox.customImagesBlocked;
  useEffect(() => {
    if (!open || !token) return;
    setImageChoicesFailed(false);
    if (!imagePolicy || imagePolicy === 'off' || imagesBlocked) {
      setImageChoices([]);
      return;
    }
    setImageChoices(null);
    let current = true;
    getImageChoices()
      .then((list) => { if (current) setImageChoices(list); })
      .catch(() => { if (current) setImageChoicesFailed(true); });
    return () => { current = false; };
  }, [open, token, imagePolicy, imagesBlocked]);

  // The executor coming online while the dialog is open is exactly the
  // moment the list should refresh — it is what the user is waiting for.
  useEffect(() => {
    if (!open || local.state !== 'online') return;
    void loadExecutors();
  }, [open, local.state, loadExecutors]);

  // Repos load once the GitHub source is chosen and a connection exists.
  useEffect(() => {
    const wantsRepos = (where === 'remote' && source === 'github') || (where === 'local' && deviceRepo);
    if (!open || !wantsRepos || !connected) return;
    let current = true;
    setReposLoading(true);
    setReposError(null);
    getGithubRepos()
      .then((list) => { if (current) setRepos(list); })
      .catch((err: unknown) => {
        if (!current) return;
        setRepos([]);
        setReposError(describeRequestError(err, 'GitHub did not answer.'));
      })
      .finally(() => { if (current) setReposLoading(false); });
    return () => { current = false; };
  }, [open, where, source, connected, deviceRepo, reposAsk]);

  // A repository for one of the person's machines: which are already there?
  // Asked of the machine once the option is chosen, so those can be listed
  // first, and again for each repository picked, so what is preselected is
  // never from an answer that is minutes old; until it answers, nothing can
  // be confirmed. Asking again keeps the last answer: the list stays.
  const executorForAsk = where === 'local' && deviceRepo ? executorId : null;
  useEffect(() => {
    if (!open || !executorForAsk) return;
    let current = true;
    setMachineRepos((s) => askMachine(s, executorForAsk));
    getExecutorRepos(executorForAsk)
      .then((list) => { if (current) setMachineRepos((s) => ({ ...s, ...machineAnswered(list) })); })
      .catch(() => { if (current) setMachineRepos((s) => ({ ...s, asking: false, failed: true })); });
    return () => { current = false; };
  }, [open, executorForAsk, machineAsk, repo]);

  // The first answer is waited for a little, then the list shows anyway: a
  // slow machine must not hold back a list that is already here.
  useEffect(() => {
    setMachineWaitedOut(false);
    if (!open || !executorForAsk) return;
    const timer = setTimeout(() => { setMachineWaitedOut(true); }, MACHINE_WAIT_MS);
    return () => { clearTimeout(timer); };
  }, [open, executorForAsk]);

  // What could not be asked is asked again when the server is back.
  const wasReachable = useRef(reachable);
  useEffect(() => {
    if (asksAgainOnReconnect(wasReachable.current, reachable, machineRepos.failed && !machineRepos.asking)) setMachineAsk((n) => n + 1);
    if (asksAgainOnReconnect(wasReachable.current, reachable, reposError !== null)) setReposAsk((n) => n + 1);
    wasReachable.current = reachable;
  }, [reachable, machineRepos.failed, machineRepos.asking, reposError]);

  // What the machine's answer means here (lib/deviceRepo.ts), and what is
  // preselected for the chosen repository.
  const machineView = machineRepoView({
    onMachine: executorForAsk !== null,
    state: machineRepos,
    repo: repo?.full_name ?? null,
    waitedOut: machineWaitedOut,
  });
  const copies = machineView.copies;
  const preselect = machineView.target;
  useEffect(() => {
    setRepoTarget(preselect);
    // Only when the answer or the repository changes, never on a re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [where, deviceRepo, repo, machineRepos]);

  // Branches follow the chosen repo; the base defaults to the repo's default.
  useEffect(() => {
    if (!repo) {
      setBranches([]);
      setBranchError(null);
      return;
    }
    const [owner, name] = repo.full_name.split('/');
    setBaseBranch(repo.default_branch);
    setBranchName(`loxaic/${Math.random().toString(16).slice(2, 10)}`);
    setBranchError(null);
    setBranches([]);
    setBranchesLoading(true);
    // A repository picked before the last one's branches came: those never
    // land under this one.
    let current = true;
    getGithubBranches(owner, name)
      .then((b) => {
        if (!current) return;
        setBranches(b.branches);
        setBranchError(null);
      })
      .catch((err: unknown) => {
        if (!current) return;
        // Listing branches is the first thing here that needs `Contents: read`,
        // so this is the earliest a token that cannot reach the repo's code can
        // possibly say so. Swallowing it silently and showing the default
        // branch is what let someone pick a repo, start a chat, and only learn
        // minutes later — from the model, quoting git — that nothing could be
        // cloned. The fallback stays so an unrelated blip does not block
        // selection; creation refuses clearly either way.
        setBranches([repo.default_branch]);
        setBranchError(err instanceof Error ? err.message : 'Could not list branches for this repository.');
      })
      .finally(() => { if (current) setBranchesLoading(false); });
    return () => { current = false; };
  }, [repo]);

  // Default the machine to this one when it is connected, else the first.
  useEffect(() => {
    if (executorId && executors.some((e) => e.id === executorId)) return;
    const mine = executors.find((e) => e.id === local.executorId) ?? executors.at(0);
    setExecutorId(mine?.id ?? null);
    setLocalPath(null);
    setNewFolder(false);
    setDeviceRepo(false);
    // A choice made against one machine must not survive onto another that
    // cannot honour it.
    if (!mine?.capabilities.container) setIsolation('direct');
  }, [executors, executorId, local.executorId]);

  // Repositories already on the chosen machine come first in its list, in
  // the order the open list was first shown in (listPins).
  const pinsShownWith = useRef<DeviceRepo[] | null>(null);
  const pins = listPins({ open: repoPickerOpen, shownWith: pinsShownWith.current, answer: machineView.onMachine });
  const repoListShown = repoPickerOpen && machineView.listReady && !reposLoading && repos.length > 0;
  pinsShownWith.current = repoListShown ? pins : null;
  const repoItems = useMemo(
    () => repoPickerItems(repos, machineView.onMachine, pins),
    [repos, machineView.onMachine, pins],
  );
  const branchItems = useMemo(() => branchPickerItems(branches, repo?.default_branch ?? null), [branches, repo]);

  const githubBlockedReason = !sandboxAvailable
    ? 'Sandboxes are unavailable on this server, so nothing can be cloned.'
    : !allowNetwork
      ? 'Cloning needs network access, which sandboxes on this server do not have. An admin can enable it under Settings → Agent Sandbox.'
      : connected === false
        ? 'GitHub is not connected.'
        : null;

  // Local is offered whenever *any* of the user's machines is connected —
  // this one, or another one running the desktop app. The reason shown when
  // none is names what to do about it.
  const localBlockedReason =
    executors.length > 0
      ? null
      : !local.available
        ? 'Only from the Loxaic desktop app: open this chat there to work in a folder on that machine.'
        : local.state === 'unavailable'
          ? (local.reason ?? 'The desktop app has no executor built.')
          : local.state === 'unauthorized'
            ? 'This machine could not sign in to the server — sign out and back in.'
            : local.state === 'online'
              ? 'Connecting your machine to the server…'
              : `Your machine is ${local.state === 'connecting' ? 'reconnecting to the server' : local.reason ?? 'not connected'}…`;

  const selectedExecutor = executors.find((e) => e.id === executorId) ?? null;
  // A new folder can be made in the machine's own Loxaic folder, by a desktop
  // new enough to make one.
  const canMakeFolder = Boolean(selectedExecutor?.defaultRoot) && selectedExecutor?.capabilities.makeDir === true;
  // A Windows machine without Git Bash: only a container can run commands
  // there. Absent from an older executor, which could.
  const noShell = selectedExecutor?.capabilities.shell === false;
  const isThisMachine = selectedExecutor !== null && selectedExecutor.id === local.executorId;
  // From another device only the Loxaic folder may be used (the server
  // refuses the rest); on the machine itself, every folder picked there.
  const offeredRoots =
    selectedExecutor === null
      ? []
      : isThisMachine || selectedExecutor.capabilities.makeDir !== true
        ? selectedExecutor.roots
        : selectedExecutor.roots.filter((r) => r === selectedExecutor.defaultRoot);

  const pickFolder = async () => {
    setPicking(true);
    setPickError(null);
    try {
      const picked = await local.pickDirectory();
      if (!picked) return;
      // The path is only usable once the server has heard about it from the
      // executor; wait for that rather than letting a send fail with "not a
      // folder you have chosen" a moment later.
      const deadline = Date.now() + ROOT_SYNC_TIMEOUT_MS;
      for (;;) {
        const list = await loadExecutors();
        const mine = list.find((e) => e.id === local.executorId);
        if (mine?.roots.includes(picked)) {
          setExecutorId(mine.id);
          setLocalPath(picked);
          return;
        }
        if (Date.now() > deadline) {
          setPickError('The server has not heard about that folder yet — try again in a moment.');
          return;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    } catch (err) {
      setPickError(err instanceof Error ? err.message : 'Could not choose a folder');
    } finally {
      setPicking(false);
    }
  };

  const chosenBefore = value.kind !== 'local' && value.image ? value.image : null;
  const images = chooserImages({
    choices: imageChoices,
    failed: imageChoicesFailed,
    current: chosenBefore,
    chosen: imageId,
    source,
  });
  const options = images.options;
  const chosenImage = images.chosenId;
  const imageLabel = options.find((o) => o.id === chosenImage)?.label ?? '';
  const showImages = options.length > 1 || imageChoices === null;

  const deviceRepoChoice =
    where === 'local' && deviceRepo && selectedExecutor && repo && repoTarget
      ? deviceRepoWorkspace({
          executor: { id: selectedExecutor.id, name: selectedExecutor.name, defaultRoot: selectedExecutor.defaultRoot ?? null },
          isolation,
          repo: repo.full_name,
          target: repoTarget,
          baseBranch,
          branch: branchName,
        })
      : null;
  // Enabled exactly when nothing is missing, and what is missing is said
  // under the button.
  const blockedReason = confirmBlockedReason({
    where,
    source,
    imagesReady: images.ready,
    machine: selectedExecutor ? { name: selectedExecutor.name, defaultRoot: selectedExecutor.defaultRoot ?? null } : null,
    noShellDirect: noShell && isolation === 'direct',
    deviceRepo,
    folderChosen: localPath !== null,
    repo: repo?.full_name ?? null,
    target: repoTarget,
    baseBranch,
    branch: branchName,
  });
  const canConfirm = blockedReason === null;

  const confirm = () => {
    if (where === 'local') {
      if (deviceRepo) {
        if (deviceRepoChoice) onChange(deviceRepoChoice);
      } else if (selectedExecutor && localPath) {
        onChange({
          kind: 'local',
          executorId: selectedExecutor.id,
          executorName: selectedExecutor.name,
          path: localPath,
          isolation,
          ...(newFolder ? { newFolder: true as const } : {}),
        });
      }
    } else {
      const image = chosenImage ? { image: { id: chosenImage, label: imageLabel } } : {};
      if (source === 'scratch') onChange({ kind: 'scratch', ...image });
      else if (repo) onChange({ kind: 'github', repo: repo.full_name, baseBranch, branch: branchName.trim(), ...image });
    }
    onClose();
  };

  return (
    <Modal isOpen={open} onClose={onClose} size="md">
      <ModalBackdrop />
      <ModalContent testID="agent.workspace.dialog" className="max-h-[85%]">
        <ModalHeader>
          <Heading size="sm">Where should this run?</Heading>
          <ModalCloseButton>
            <Icon as={CloseIcon} />
          </ModalCloseButton>
        </ModalHeader>
        {/* A drag puts the keyboard away: on a phone it covers the footer, and the
            repository list sits under a search field. */}
        <ModalBody scrollEnabled keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled">
          <VStack space="lg">
            <VStack space="xs">
              <Text size="xs" className="text-muted-foreground">
                Machine
              </Text>
              <OptionRow
                testID="agent.workspace.remote"
                icon={Server}
                title={hostName ? `Remote — ${hostName}` : 'Remote — this server'}
                detail="In a sandbox on the server you are connected to."
                selected={where === 'remote'}
                onPress={() => { setWhere('remote'); }}
              />
              <OptionRow
                testID="agent.workspace.local"
                icon={Laptop}
                title="Local — one of your machines"
                detail={localBlockedReason ?? 'Directly in a folder on a machine of yours that has the desktop app open.'}
                selected={where === 'local'}
                disabled={localBlockedReason !== null}
                onPress={() => { setWhere('local'); }}
              />
            </VStack>

            {where === 'local' && (
              <VStack space="sm">
                <Text size="xs" className="text-muted-foreground">
                  Which machine
                </Text>
                <VStack space="xs">
                  {executors.map((e) => (
                    <OptionRow
                      key={e.id}
                      testID={`agent.workspace.executor.${e.id}`}
                      icon={e.id === local.executorId ? Laptop : Monitor}
                      title={e.id === local.executorId ? `${e.name} — this machine` : e.name}
                      detail={e.roots.length === 0 ? 'No folders chosen yet.' : `${String(e.roots.length)} folder${e.roots.length === 1 ? '' : 's'} available`}
                      selected={executorId === e.id}
                      onPress={() => {
                        setExecutorId(e.id);
                        setLocalPath(null);
                        setNewFolder(false);
                        // Same rule as the default-machine effect above: a
                        // container choice must not carry onto a machine
                        // without an engine, where it would render selected
                        // *and* disabled and then be refused after the
                        // workspace was already fixed.
                        if (!e.capabilities.container) setIsolation('direct');
                      }}
                    />
                  ))}
                </VStack>

                {selectedExecutor && (
                  <VStack space="xs">
                    <Text size="xs" className="text-muted-foreground">
                      Folder
                    </Text>
                    {canMakeFolder && (
                      <Pressable
                        testID="agent.workspace.newFolder"
                        aria-selected={newFolder}
                        onPress={() => {
                          setNewFolder(true);
                          setDeviceRepo(false);
                          setLocalPath(selectedExecutor.defaultRoot ?? null);
                        }}
                        className={`flex-row items-center justify-between rounded-md border px-3 py-2 ${
                          newFolder ? 'border-primary bg-primary/10' : 'border-border bg-card'
                        }`}
                      >
                        <VStack className="min-w-0 flex-1">
                          <Text size="sm" className="text-foreground">
                            New folder
                          </Text>
                          <Text size="xs" className="text-muted-foreground" numberOfLines={1}>
                            {`In ${selectedExecutor.defaultRoot ?? ''}`}
                          </Text>
                        </VStack>
                        {newFolder && <Icon as={Check} size="sm" className="text-primary" />}
                      </Pressable>
                    )}
                    {canMakeFolder && selectedExecutor.capabilities.repos === true && (
                      <Pressable
                        testID="agent.workspace.deviceRepo"
                        aria-selected={deviceRepo}
                        onPress={() => {
                          setDeviceRepo(true);
                          setNewFolder(false);
                          setLocalPath(null);
                          // It runs with that machine's own GitHub login,
                          // which a container there does not have.
                          setIsolation('direct');
                        }}
                        className={`flex-row items-center justify-between rounded-md border px-3 py-2 ${
                          deviceRepo ? 'border-primary bg-primary/10' : 'border-border bg-card'
                        }`}
                      >
                        <VStack className="min-w-0 flex-1">
                          <Text size="sm" className="text-foreground">
                            A GitHub repository
                          </Text>
                          <Text size="xs" className="text-muted-foreground">
                            {connected === false ? 'Connect GitHub in Settings first.' : "In that machine's Loxaic folder, with its own git login."}
                          </Text>
                        </VStack>
                        {deviceRepo && <Icon as={Check} size="sm" className="text-primary" />}
                      </Pressable>
                    )}
                    {offeredRoots.length === 0 && !isThisMachine && !canMakeFolder && (
                      <Text size="xs" className="text-muted-foreground">
                        Folders are chosen on that machine, in its own desktop app.
                      </Text>
                    )}
                    {!isThisMachine && selectedExecutor.capabilities.makeDir === true && (
                      <Text testID="agent.workspace.remoteFolders" size="xs" className="text-muted-foreground">
                        From another device, work on that machine starts in its Loxaic folder. Its commands
                        still run as you, as they would on that machine.
                      </Text>
                    )}
                    {offeredRoots.map((root) => (
                      <Pressable
                        key={root}
                        testID={`agent.workspace.root.${encodeURIComponent(root)}`}
                        onPress={() => {
                          setNewFolder(false);
                          setDeviceRepo(false);
                          setLocalPath(root);
                        }}
                        className={`flex-row items-center justify-between rounded-md border px-3 py-2 ${
                          localPath === root && !newFolder ? 'border-primary bg-primary/10' : 'border-border bg-card'
                        }`}
                      >
                        <Text size="sm" className="flex-1 text-foreground" numberOfLines={1}>
                          {root}
                        </Text>
                        <HStack space="sm" className="items-center">
                          {localPath === root && !newFolder && <Icon as={Check} size="sm" className="text-primary" />}
                          {isThisMachine && (
                            <Pressable
                              testID={`agent.workspace.root.remove.${encodeURIComponent(root)}`}
                              onPress={() => {
                                void local.removeRoot(root).then(() => loadExecutors());
                                if (localPath === root) setLocalPath(null);
                              }}
                              className="rounded-sm p-1 web:hover:bg-muted/50"
                            >
                              <Icon as={X} size="xs" className="text-muted-foreground" />
                            </Pressable>
                          )}
                        </HStack>
                      </Pressable>
                    ))}
                    {isThisMachine && (
                      <Button
                        testID="agent.workspace.pickDirectory"
                        variant="outline"
                        size="sm"
                        isDisabled={picking}
                        onPress={() => { void pickFolder(); }}
                      >
                        <Icon as={FolderPlus} size="sm" className="text-foreground" />
                        <ButtonText>{picking ? 'Choosing…' : 'Choose a folder on this machine…'}</ButtonText>
                      </Button>
                    )}
                    {pickError && (
                      <Text testID="agent.workspace.pickError" size="xs" className="text-destructive">
                        {pickError}
                      </Text>
                    )}
                  </VStack>
                )}

                <VStack space="xs">
                  <Text size="xs" className="text-muted-foreground">
                    Isolation
                  </Text>
                  <OptionRow
                    testID="agent.workspace.isolation.direct"
                    icon={ShieldOff}
                    title="Direct"
                    detail={
                      noShell
                        ? 'Needs Git for Windows on that machine (git-scm.com), then a restart of Loxaic there.'
                        : 'Commands run as you, in that folder, with no sandbox. Every change is immediate and real.'
                    }
                    selected={isolation === 'direct'}
                    disabled={noShell}
                    onPress={() => { setIsolation('direct'); }}
                  />
                  {noShell && (
                    <Text testID={`agent.workspace.executor.${selectedExecutor.id}.noShell`} size="xs" className="text-warning">
                      This Windows machine can't run commands directly until Git for Windows is installed there.
                    </Text>
                  )}
                  <OptionRow
                    testID="agent.workspace.isolation.container"
                    icon={Container}
                    title="Container"
                    detail={
                      deviceRepo
                        ? "Not for a GitHub repository: it runs with that machine's own GitHub login, which a container there doesn't have."
                        : selectedExecutor?.capabilities.container
                          ? 'The folder is mounted into a container on that machine. The agent sees it and nothing else of the filesystem.'
                          : 'Needs Docker or Podman running on that machine.'
                    }
                    selected={isolation === 'container'}
                    disabled={deviceRepo || !selectedExecutor?.capabilities.container}
                    onPress={() => { setIsolation('container'); }}
                  />
                </VStack>

                <Text testID="agent.workspace.localWarning" size="xs" className="text-warning">
                  {isolation === 'container'
                    ? 'Anyone you share this chat with as an editor will be running commands on your machine, inside that container.'
                    : 'Anyone you share this chat with as an editor will be running commands on your machine.'}
                </Text>
              </VStack>
            )}

            {where === 'remote' && (
              <VStack space="xs">
                <Text size="xs" className="text-muted-foreground">
                  Start from
                </Text>
                <OptionRow
                  testID="agent.workspace.source.scratch"
                  icon={FolderOpen}
                  title="Empty workspace"
                  detail="A fresh directory. Good for experiments and new projects."
                  selected={source === 'scratch'}
                  onPress={() => { setSource('scratch'); }}
                />
                <OptionRow
                  testID="agent.workspace.source.github"
                  icon={FolderGit2}
                  title="A GitHub repository"
                  detail={githubBlockedReason ?? 'Cloned onto a new branch. The agent can push it and open a pull request, asking you first, or you can from the Inspector.'}
                  selected={source === 'github'}
                  disabled={githubBlockedReason !== null}
                  onPress={() => { setSource('github'); }}
                />
                {githubBlockedReason !== null && connected === false && sandboxAvailable && allowNetwork && (
                  <Pressable
                    testID="agent.workspace.connectGithub"
                    onPress={() => {
                      onClose();
                      shell.openSettings('github');
                    }}
                  >
                    <Text size="xs" className="text-primary">
                      Connect GitHub in Settings →
                    </Text>
                  </Pressable>
                )}
              </VStack>
            )}

            {((where === 'remote' && source === 'github') || (where === 'local' && deviceRepo)) && connected && (
              <VStack space="sm">
                <Text size="xs" className="text-muted-foreground">
                  Repository
                </Text>
                {machineView.failed && (
                  <VStack space="xs">
                    <Text testID="agent.workspace.repoCheckFailed" size="xs" className="text-warning">
                      {`Couldn't ask ${selectedExecutor?.name ?? 'that machine'} which repositories it already has, so a new clone would be made.`}
                    </Text>
                    <Pressable
                      testID="agent.workspace.repoCheckRetry"
                      disabled={!reachable}
                      onPress={() => { setMachineAsk((n) => n + 1); }}
                    >
                      <Text size="xs" className={reachable ? 'text-primary' : 'text-muted-foreground'}>
                        Try again
                      </Text>
                    </Pressable>
                  </VStack>
                )}
                {machineView.checking && machineView.listReady && (
                  <Text testID="agent.workspace.repoChecking" size="xs" className="text-muted-foreground">
                    {`Still checking which are already on ${selectedExecutor?.name ?? 'that machine'}…`}
                  </Text>
                )}
                {reposLoading || !machineView.listReady ? (
                  <HStack space="sm" className="items-center justify-center py-4">
                    <Spinner />
                    {!machineView.listReady && (
                      <Text testID="agent.workspace.repoChecking" size="xs" className="text-muted-foreground">
                        {`Checking which are already on ${selectedExecutor?.name ?? 'that machine'}…`}
                      </Text>
                    )}
                  </HStack>
                ) : reposError !== null ? (
                  <VStack space="xs">
                    <Text testID="agent.workspace.reposLoadError" size="xs" className="text-warning">
                      {`Couldn't load your repositories. ${reposError}`}
                    </Text>
                    <Pressable
                      testID="agent.workspace.reposRetry"
                      disabled={!reachable}
                      onPress={() => { setReposAsk((n) => n + 1); }}
                    >
                      <Text size="xs" className={reachable ? 'text-primary' : 'text-muted-foreground'}>
                        Try again
                      </Text>
                    </Pressable>
                  </VStack>
                ) : repos.length === 0 ? (
                  <Text size="xs" className="text-muted-foreground">
                    No repositories found for this token.
                  </Text>
                ) : (
                  <SearchPicker
                    testID="agent.workspace.repoPicker"
                    searchTestID="agent.workspace.repoSearch"
                    items={repoItems}
                    selectedKey={repo ? String(repo.id) : null}
                    placeholder="Choose a repository"
                    searchPlaceholder="Search your repositories…"
                    open={repoPickerOpen}
                    onOpenChange={setRepoPickerOpen}
                    onSelect={(key) => {
                      setRepo(repos.find((r) => String(r.id) === key) ?? null);
                      setBasePickerOpen(false);
                    }}
                  />
                )}

                {repo && where === 'local' && copies === null && (
                  <Box className="items-center py-2">
                    <Spinner />
                  </Box>
                )}
                {repo && where === 'local' && copies !== null && copies.length > 0 && (
                  <VStack testID="agent.workspace.repoExisting" space="xs">
                    <Text size="xs" className="text-muted-foreground">
                      {`${repo.full_name} is already on ${selectedExecutor?.name ?? 'that machine'}.`}
                    </Text>
                    {copies.map((c) => (
                      <VStack key={c.path} space="xs">
                        <Pressable
                          testID={`agent.workspace.repoWorktree.${encodeURIComponent(c.path)}`}
                          aria-selected={isTarget(repoTarget, 'worktree', c.path)}
                          onPress={() => { setRepoTarget({ worktree: c.path }); }}
                          className={`rounded-md border px-3 py-2 ${isTarget(repoTarget, 'worktree', c.path) ? 'border-primary bg-primary/10' : 'border-border bg-card'}`}
                        >
                          <Text size="sm" className="text-foreground">
                            {`New worktree of ${folderLabel(c.path)}`}
                          </Text>
                          <Text size="xs" className="text-muted-foreground" numberOfLines={1}>
                            {`Its own branch and folder, in ${folderLabel(c.path)}/.loxaic/worktrees.`}
                          </Text>
                        </Pressable>
                        <Pressable
                          testID={`agent.workspace.repoExisting.${encodeURIComponent(c.path)}`}
                          aria-selected={isTarget(repoTarget, 'existing', c.path)}
                          onPress={() => { setRepoTarget({ existing: c.path }); }}
                          className={`rounded-md border px-3 py-2 ${isTarget(repoTarget, 'existing', c.path) ? 'border-primary bg-primary/10' : 'border-border bg-card'}`}
                        >
                          <Text size="sm" className="text-foreground">
                            {`Work in ${folderLabel(c.path)} as it is`}
                          </Text>
                          <Text
                            testID={`agent.workspace.repoExisting.detail.${encodeURIComponent(c.path)}`}
                            size="xs"
                            className="text-muted-foreground"
                            numberOfLines={1}
                          >
                            {c.branch ? `On ${c.branch}, with whatever changes are there.` : 'With whatever changes are there.'}
                          </Text>
                        </Pressable>
                      </VStack>
                    ))}
                    <Pressable
                      testID="agent.workspace.repoNew"
                      aria-selected={repoTarget === 'new'}
                      onPress={() => { setRepoTarget('new'); }}
                      className={`rounded-md border px-3 py-2 ${repoTarget === 'new' ? 'border-primary bg-primary/10' : 'border-border bg-card'}`}
                    >
                      <Text size="sm" className="text-foreground">
                        Clone into a new folder
                      </Text>
                      <Text size="xs" className="text-muted-foreground">
                        A fresh copy on a new branch, beside the one that is there.
                      </Text>
                    </Pressable>
                  </VStack>
                )}

                {repo && (where === 'remote' || makesBranch(repoTarget)) && (
                  <VStack space="sm">
                    <Text size="xs" className="text-muted-foreground">
                      Start from branch
                    </Text>
                    <SearchPicker
                      testID="agent.workspace.basePicker"
                      searchTestID="agent.workspace.baseSearch"
                      items={branchItems}
                      selectedKey={baseBranch === '' ? null : baseBranch}
                      selectedTitle={baseBranch === '' ? undefined : baseBranch}
                      placeholder="Choose a branch"
                      searchPlaceholder="Search branches…"
                      open={basePickerOpen}
                      loading={branchesLoading}
                      onOpenChange={setBasePickerOpen}
                      onSelect={setBaseBranch}
                    />
                    {branchError && (
                      <Text testID="agent.workspace.branchError" size="xs" className="text-warning">
                        {branchError}
                      </Text>
                    )}
                    <Text size="xs" className="text-muted-foreground">
                      Work on a new branch named
                    </Text>
                    <Input className="border-border bg-card">
                      <InputField
                        testID="agent.workspace.branchName"
                        value={branchName}
                        onChangeText={setBranchName}
                        autoCapitalize="none"
                        autoCorrect={false}
                      />
                    </Input>
                  </VStack>
                )}
              </VStack>
            )}

            {where === 'remote' && showImages && (
              <VStack space="xs">
                <Text size="xs" className="text-muted-foreground">
                  Image
                </Text>
                {imageChoices === null && (
                  <Text testID="agent.workspace.image.loading" size="xs" className="text-muted-foreground">
                    Checking which images you can use…
                  </Text>
                )}
                {options.map((o) => (
                  <OptionRow
                    key={o.id ?? 'builtin'}
                    testID={`agent.workspace.image.${o.id ?? 'builtin'}`}
                    icon={Layers}
                    title={o.label}
                    detail={o.disabledReason ?? o.detail}
                    selected={chosenImage === o.id}
                    disabled={o.disabledReason !== null}
                    onPress={() => { setImageId(o.id); }}
                  />
                ))}
              </VStack>
            )}

            {where === 'remote' && config && (
              <Text testID="agent.workspace.retention" size="xs" className="text-muted-foreground">
                {describeRetention(config.sandbox.retention)}
              </Text>
            )}
          </VStack>
        </ModalBody>
        <ModalFooter className="border-t border-border">
          {blockedReason !== null && (
            <Text testID="agent.workspace.blockedReason" size="xs" className="min-w-0 flex-1 text-muted-foreground">
              {blockedReason}
            </Text>
          )}
          <Button testID="agent.workspace.confirm" className="shrink-0" onPress={confirm} isDisabled={!canConfirm}>
            <ButtonText>Use this workspace</ButtonText>
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

function OptionRow({
  testID,
  icon,
  title,
  detail,
  selected,
  disabled,
  onPress,
}: {
  testID: string;
  icon: typeof Server;
  title: string;
  detail: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={disabled}
      className={`flex-row items-center justify-between rounded-md border px-3 py-2.5 ${
        selected ? 'border-primary bg-primary/10' : 'border-border bg-card'
      } ${disabled ? 'opacity-50' : ''}`}
    >
      <HStack space="sm" className="flex-1 items-center">
        <Icon as={icon} size="sm" className={selected ? 'text-primary' : 'text-muted-foreground'} />
        <VStack className="flex-1">
          <Text size="sm" className="text-foreground">
            {title}
          </Text>
          <Text size="xs" className="text-muted-foreground">
            {detail}
          </Text>
        </VStack>
      </HStack>
      {selected && !disabled && <Icon as={Check} size="sm" className="text-primary" />}
    </Pressable>
  );
}

function isTarget(target: RepoTarget | null, kind: 'worktree' | 'existing', path: string): boolean {
  if (target === null || target === 'new') return false;
  return kind === 'worktree' ? 'worktree' in target && target.worktree === path : 'existing' in target && target.existing === path;
}

/** The last part of a folder's path, either separator. */
function folderLabel(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? p;
}
