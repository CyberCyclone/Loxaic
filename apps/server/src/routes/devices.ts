/**
 * Devices as model providers (#371).
 *
 * The owner's routes (`/v1/devices`): list your own devices, offer one's models
 * to everyone on this host or take that back, and forget one. Another user's
 * device answers exactly as a missing one does — 404, same body — so these
 * routes are not a way to learn which devices exist.
 *
 * The owner's desktops (`/v1/devices/desktops`): the ones signed in here now
 * that could run models for this host, and their "Run models on this device"
 * switch, which the owner can set from any of their devices. Owner only: an
 * admin can switch a device off, never start one running on someone's machine.
 *
 * The admin's routes (`/v1/admin/devices`): every device, and two switches.
 * An admin can switch a device off for everyone, or stop it being shared; an
 * admin can never *start* sharing someone's machine — that is its owner's
 * decision alone, since it puts other people's prompts on their computer.
 */
import type { FastifyInstance } from "fastify";
import { authenticate, requireAdmin } from "../auth/middleware";
import { toDesktopViews, toDeviceView } from "../devices/policy.ts";
import { getExecutor, listExecutors, RunModelsError, setExecutorRunModels } from "../executor/registry.ts";
import { closeNode, isNodeOnline, liveNode, notifyDeviceChange, setNodeDisabled } from "../devices/registry.ts";
import { NODE_CLOSE } from "../node/protocol.ts";
import {
  deleteDevice,
  getDeviceRecord,
  listDeviceRecords,
  storedModels,
  updateDevice,
  type DeviceRecord,
} from "../devices/store.ts";

const NOT_FOUND = { error: "Device not found" } as const;
const DESKTOP_NOT_FOUND = { error: "Desktop not found" } as const;

function view(record: DeviceRecord, viewerId: string) {
  const live = liveNode(record.id);
  return toDeviceView(record, record.ownerName, viewerId, {
    online: live !== null,
    modelCount: (live?.models ?? storedModels(record)).length,
  });
}

export function deviceRoutes(app: FastifyInstance) {
  app.get("/v1/devices", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const records = await listDeviceRecords();
    return records.filter((d) => d.userId === userId).map((d) => view(d, userId));
  });

  app.get("/v1/devices/desktops", async (request, reply) => {
    const userId = await authenticate(request, reply);
    return toDesktopViews(listExecutors(userId));
  });

  app.patch<{ Params: { id: string }; Body: { run_models?: unknown } }>(
    "/v1/devices/desktops/:id",
    async (request, reply) => {
      const userId = await authenticate(request, reply);
      // Another user's machine answers exactly as a missing one.
      if (getExecutor(request.params.id)?.userId !== userId) return reply.code(404).send(DESKTOP_NOT_FOUND);
      const runModels = (request.body as { run_models?: unknown } | undefined)?.run_models;
      if (typeof runModels !== "boolean") return reply.code(400).send({ error: "`run_models` must be true or false" });
      try {
        const [desktop] = toDesktopViews([await setExecutorRunModels(request.params.id, runModels)]);
        return desktop;
      } catch (err) {
        if (!(err instanceof RunModelsError)) throw err;
        return reply.code(err.reason === "timeout" ? 504 : 409).send({ error: err.message });
      }
    },
  );

  app.patch<{ Params: { id: string }; Body: { shared?: unknown } }>("/v1/devices/:id", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const record = await getDeviceRecord(request.params.id);
    if (record?.userId !== userId) return reply.code(404).send(NOT_FOUND);
    // A body is the client's claim: it may be absent whatever the type says.
    const shared = (request.body as { shared?: unknown } | undefined)?.shared;
    if (typeof shared !== "boolean") return reply.code(400).send({ error: "`shared` must be true or false" });
    const updated = await updateDevice(record.id, { shared });
    if (!updated) return reply.code(404).send(NOT_FOUND);
    notifyDeviceChange(record.id);
    return view({ ...updated, ownerName: record.ownerName }, userId);
  });

  app.delete<{ Params: { id: string } }>("/v1/devices/:id", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const record = await getDeviceRecord(request.params.id);
    if (record?.userId !== userId) return reply.code(404).send(NOT_FOUND);
    // A connected device would be back the moment it reconnects, under a new
    // slug that breaks every conversation that used its models. Forgetting a
    // device is for one that is gone.
    if (isNodeOnline(record.id)) {
      return reply.code(409).send({
        error: "This device is connected. Turn off \"Run models on this device\" on it first.",
      });
    }
    await deleteDevice(record.id);
    // A node that registered between the check above and the delete would
    // otherwise stay connected under a row that no longer exists.
    closeNode(record.id, NODE_CLOSE.forgotten, "This device was forgotten");
    notifyDeviceChange(record.id);
    return { ok: true };
  });

  app.get("/v1/admin/devices", async (request, reply) => {
    const userId = await requireAdmin(request, reply);
    const records = await listDeviceRecords();
    return records.map((d) => view(d, userId));
  });

  app.patch<{ Params: { id: string }; Body: { adminDisabled?: unknown; shared?: unknown } }>(
    "/v1/admin/devices/:id",
    async (request, reply) => {
      const userId = await requireAdmin(request, reply);
      const record = await getDeviceRecord(request.params.id);
      if (!record) return reply.code(404).send(NOT_FOUND);
      const body = (request.body as { adminDisabled?: unknown; shared?: unknown } | undefined) ?? {};
      const patch: { adminDisabled?: boolean; shared?: boolean } = {};
      if (body.adminDisabled !== undefined) {
        if (typeof body.adminDisabled !== "boolean") {
          return reply.code(400).send({ error: "`adminDisabled` must be true or false" });
        }
        patch.adminDisabled = body.adminDisabled;
      }
      if (body.shared !== undefined) {
        if (body.shared !== false) {
          return reply.code(400).send({ error: "Only a device's owner can offer its models to everyone." });
        }
        patch.shared = false;
      }
      if (Object.keys(patch).length === 0) return reply.code(400).send({ error: "Nothing to change" });
      const updated = await updateDevice(record.id, patch);
      if (!updated) return reply.code(404).send(NOT_FOUND);
      if (patch.adminDisabled !== undefined) setNodeDisabled(record.id, patch.adminDisabled);
      notifyDeviceChange(record.id);
      return view({ ...updated, ownerName: record.ownerName }, userId);
    },
  );
}
