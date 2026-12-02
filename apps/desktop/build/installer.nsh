# Included by electron-builder in both the Windows installer and the
# uninstaller it builds (builder-variants.cjs's nsis.include).
#
# An upgrade runs the uninstaller of the version already installed, passing
# --updated. That makes it move every file, one at a time, into
# %TEMP%\nsXXXXX.tmp\old-install, and put them all back if one move fails. That
# folder's path can be longer than the install folder's, so a file that was
# installed within Windows' 260-character limit can be over it there. Then every
# attempt fails, the installer makes five of them over tens of thousands of
# files, and it finally says the app cannot be closed. That uninstaller has
# already shipped, so only the new installer can avoid this: it moves
# resources/, which holds the deep paths and nearly all the files, out of the
# way first.
#
# It is moved beside the install folder (OLD_RESOURCES), not deleted, so the
# upgrade is all or nothing. The rename fails while a file under resources/ is
# in use, leaving everything as it was. Once the old uninstaller has run,
# customUnInstallCheck deletes the moved folder if it succeeded, and puts it
# back if it failed, so a failed upgrade leaves the old version whole. The
# app's data is not in $INSTDIR.

# electron-builder includes these itself only when customCheckAppRunning is not
# defined, and its _CHECK_APP_RUNNING needs them.
!include "getProcessInfo.nsh"
Var pid

# A sibling of $INSTDIR, so on the same volume and untouched by the old
# uninstaller. Every path under it is 6 characters shorter than under
# $INSTDIR\resources.
!define OLD_RESOURCES "$INSTDIR.old"

# Runs just before the installer starts the old uninstaller, and when an
# uninstaller starts.
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  !ifndef BUILD_UNINSTALLER
    !insertmacro moveOldResources
  !endif
!macroend

!macro moveOldResources
  # Only a folder this app was installed in.
  ${if} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
    # Anything still running from here holds files open, and the rename and
    # the deletes below would fail on every Retry.
    !insertmacro endInstalledProcesses
    # What an interrupted run left behind.
    ${if} ${FileExists} "${OLD_RESOURCES}\*.*"
      !insertmacro oldResourcesIsLink $R1
      ${if} ${FileExists} "$INSTDIR\resources\*.*"
      ${orIf} $R1 == 1
        # The installed version is whole, so this is a stale copy. This app
        # never makes a link there, so a link is never its files either.
        StrCpy $R1 0
        deleteStale:
          IntOp $R1 $R1 + 1
          !insertmacro tryDeleteOldResources stale
          ${if} ${FileExists} "${OLD_RESOURCES}\*.*"
            ${if} $R1 < 5
              Sleep 1000
              Goto deleteStale
            ${endIf}
            MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "A folder left by an earlier update, ${OLD_RESOURCES}, could not be deleted, so ${PRODUCT_NAME} cannot be updated. Nothing has been changed.$\r$\n$\r$\nClose anything using files in it, then click Retry." /SD IDCANCEL IDRETRY deleteStale
            SetErrorLevel 2
            Quit
          ${endIf}
      ${else}
        # The installed version's own resources/: put it back before anything else.
        StrCpy $R1 0
        restoreLeftover:
          IntOp $R1 $R1 + 1
          ClearErrors
          Rename "${OLD_RESOURCES}" "$INSTDIR\resources"
          ${if} ${Errors}
            ${if} $R1 < 5
              Sleep 1000
              Goto restoreLeftover
            ${endIf}
            MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${PRODUCT_NAME}'s files from an earlier update could not be moved back from ${OLD_RESOURCES}.$\r$\n$\r$\nClose anything using files in it, then click Retry." /SD IDCANCEL IDRETRY restoreLeftover
            SetErrorLevel 2
            Quit
          ${endIf}
      ${endIf}
    ${endIf}

    ${if} ${FileExists} "$INSTDIR\resources\*.*"
      StrCpy $R1 0
      renameResources:
        IntOp $R1 $R1 + 1
        ClearErrors
        Rename "$INSTDIR\resources" "${OLD_RESOURCES}"
        ${if} ${Errors}
          # A virus scanner or the search indexer lets go within seconds.
          ${if} $R1 < 5
            Sleep 1000
            Goto renameResources
          ${endIf}
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Some of ${PRODUCT_NAME}'s files are in use, so it cannot be updated. Nothing has been changed.$\r$\n$\r$\nClose anything using files in $INSTDIR\resources, then click Retry." /SD IDCANCEL IDRETRY renameResources
          SetErrorLevel 2
          Quit
        ${endIf}
    ${endIf}
    ClearErrors
  ${endIf}
!macroend

# Ends every process whose program file is under $INSTDIR or OLD_RESOURCES,
# except this one. Without PowerShell, electron-builder's check ends only the
# app's own executable, by name. If the app was force-closed, what it started
# (the embedded Postgres, the server, tsnet-proxy) is still running from
# resources/. A name alone is never enough here, since other software runs
# its own postgres.exe, so the path is compared; Win32 calls through the
# System plugin need neither PowerShell nor wmic, which Windows 11 is removing.
!macro endInstalledProcesses
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  System::Call 'kernel32::GetCurrentProcessId()i.r9'
  # The separator keeps "Loxaic Beta" out of "Loxaic".
  !insertmacro finalPath "$INSTDIR" $7
  StrCpy $7 "$7\"
  # Only the folder OLD_RESOURCES is in is resolved, and its own name kept as
  # it is: a link there is not this app's, and following it would end what
  # runs wherever it points.
  StrCpy $R2 "${OLD_RESOURCES}"
  StrLen $R3 $R2
  ${do}
    IntOp $R3 $R3 - 1
    StrCpy $R4 $R2 1 $R3
    ${if} $R4 == "\"
    ${orIf} $R3 <= 0
      ${exitDo}
    ${endIf}
  ${loop}
  IntOp $R3 $R3 + 1
  StrCpy $8 $R2 $R3
  StrCpy $R2 $R2 "" $R3
  !insertmacro finalPath $8 $8
  StrCpy $R3 $8 1 -1
  ${if} $R3 != "\"
    StrCpy $8 "$8\"
  ${endIf}
  StrCpy $8 "$8$R2\"
  # Resolving a program's path opens its file, which can block for the
  # network's timeout. A program on a network or removable drive can be
  # another name for the install folder only when that is not on a local disk.
  !insertmacro isLocalDisk "$INSTDIR" $R6
  StrCpy $6 0
  endProcesses_pass:
    IntOp $6 $6 + 1
    StrCpy $5 0
    StrCpy $1 4096
    endProcesses_list:
      System::Alloc $1
      Pop $0
      System::Call 'kernel32::K32EnumProcesses(p r0, i r1, *i .r2)i.r3'
      ${if} $3 == 0
        System::Free $0
        Goto endProcesses_done
      ${endIf}
      # A full buffer may have left some out.
      ${if} $2 == $1
      ${andIf} $1 < 1048576
        System::Free $0
        IntOp $1 $1 * 2
        Goto endProcesses_list
      ${endIf}
    StrCpy $3 0
    ${while} $3 < $2
      IntPtrOp $4 $0 + $3
      System::Call '*$4(i .r4)'
      IntOp $3 $3 + 4
      ${if} $4 == $9
      ${orIf} $4 == 0
        ${continue}
      ${endIf}
      # PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE
      System::Call 'kernel32::OpenProcess(i 0x101001, i 0, i r4)p.r4'
      ${if} $4 == 0
        ${continue}
      ${endIf}
      System::Call 'kernel32::QueryFullProcessImageNameW(p r4, i 0, w .R0, *i ${NSIS_MAX_STRLEN})i.R1'
      ${if} $R1 != 0
        StrCpy $R1 0
        !insertmacro isUnder $R0 "$INSTDIR\"
        !insertmacro isUnder $R0 "${OLD_RESOURCES}\"
        ${if} $R1 == 0
          !insertmacro isLocalDisk $R0 $R2
          ${if} $R2 == 1
          ${orIf} $R6 == 0
            # Started through another name for the same folder.
            !insertmacro finalPath $R0 $R2
            !insertmacro isUnder $R2 $7
            !insertmacro isUnder $R2 $8
          ${endIf}
        ${endIf}
        ${if} $R1 == 1
          DetailPrint "Closing $R0"
          System::Call 'kernel32::TerminateProcess(p r4, i 1)i.R1'
          ${if} $R1 != 0
            # Its files stay open until it has exited.
            System::Call 'kernel32::WaitForSingleObject(p r4, i 5000)i'
            IntOp $5 $5 + 1
          ${endIf}
        ${endIf}
      ${endIf}
      System::Call 'kernel32::CloseHandle(p r4)'
    ${endWhile}
    System::Free $0
    # Another pass for anything started while this one ran.
    ${if} $5 > 0
    ${andIf} $6 < 5
      Goto endProcesses_pass
    ${endIf}
  endProcesses_done:
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

# Sets OUT to the form of PATH that every other name for it resolves to: long
# names, with any 8.3 name, subst or mapped drive, junction or symbolic link
# followed. OUT is PATH unchanged where that cannot be read. Uses $R3 to $R5.
!macro finalPath PATH OUT
  StrCpy ${OUT} "${PATH}"
  # Passed in a register, so no character in the path is read as call syntax.
  StrCpy $R5 "${PATH}"
  # Any sharing, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS (for a folder),
  # and no access asked for, so a running program's file opens too.
  System::Call 'kernel32::CreateFileW(w R5, i 0, i 7, p 0, i 3, i 0x02000000, p 0)p.R4'
  ${if} $R4 != -1
  ${andIf} $R4 != 0
    System::Call 'kernel32::GetFinalPathNameByHandleW(p R4, w .R5, i ${NSIS_MAX_STRLEN}, i 0)i.R3'
    ${if} $R3 > 0
    ${andIf} $R3 < ${NSIS_MAX_STRLEN}
      StrCpy ${OUT} $R5
    ${endIf}
    System::Call 'kernel32::CloseHandle(p R4)'
  ${endIf}
!macroend

# Sets $R1 to 1 when PATH starts with PREFIX, ignoring case. Uses $R3 and $R4.
!macro isUnder PATH PREFIX
  StrLen $R3 "${PREFIX}"
  StrCpy $R4 "${PATH}" $R3
  ${if} $R4 == "${PREFIX}"
    StrCpy $R1 1
  ${endIf}
!macroend

# Sets OUT to 1 when PATH is on a fixed disk or RAM disk (which a subst drive
# reports for the disk it maps), and to 0 for a network folder, a network,
# removable or optical drive, or anything unreadable. Uses $R3 and $R4.
!macro isLocalDisk PATH OUT
  StrCpy ${OUT} 0
  StrCpy $R3 "${PATH}" 1 1
  ${if} $R3 == ":"
    StrCpy $R3 "${PATH}" 2
    StrCpy $R3 "$R3\"
    System::Call 'kernel32::GetDriveTypeW(w R3)i.R4'
    # DRIVE_FIXED, DRIVE_RAMDISK
    ${if} $R4 == 3
    ${orIf} $R4 == 6
      StrCpy ${OUT} 1
    ${endIf}
  ${endIf}
!macroend

# Sets OUT to 1 when OLD_RESOURCES is a junction or symbolic link, else 0.
# RMDir /r deletes what a junction points to, not the junction.
!macro oldResourcesIsLink OUT
  # Passed on the stack, so no character in the path is read as call syntax.
  Push "${OLD_RESOURCES}"
  System::Call 'kernel32::GetFileAttributesW(w s)i.s'
  Pop ${OUT}
  # INVALID_FILE_ATTRIBUTES: nothing there.
  ${if} ${OUT} == -1
    StrCpy ${OUT} 0
  ${else}
    # FILE_ATTRIBUTE_REPARSE_POINT
    IntOp ${OUT} ${OUT} & 0x400
    ${if} ${OUT} != 0
      StrCpy ${OUT} 1
    ${endIf}
  ${endIf}
!macroend

# Replaces electron-builder's handling of the old uninstaller's result
# (handleUninstallResult in installUtil.nsh) for the install folder, so it does
# what that does, and also deletes or restores the moved resources/.
!macro customUnInstallCheck
  ${if} ${Errors}
    # The old uninstaller could not be started, and the install goes on over
    # the old files, as electron-builder's own handling lets it.
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    !insertmacro deleteOldResourcesQuietly launchFailed
  ${elseif} $R0 != 0
    ${if} ${FileExists} "${OLD_RESOURCES}\*.*"
    ${andIfNot} ${FileExists} "$INSTDIR\resources\*.*"
      ClearErrors
      Rename "${OLD_RESOURCES}" "$INSTDIR\resources"
      ${if} ${Errors}
        DetailPrint "Could not move ${OLD_RESOURCES} back to $INSTDIR\resources."
        # No /SD: the old version cannot start like this, so even a silent
        # install (/S) must say so rather than quit unseen.
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0$\r$\n$\r$\n${PRODUCT_NAME} will not work until this installer is run again. Your data is not affected."
        SetErrorLevel 2
        Quit
      ${endIf}
    ${endIf}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
    SetErrorLevel 2
    Quit
  ${else}
    !insertmacro deleteOldResourcesQuietly uninstalled
  ${endIf}
!macroend

# After the old version is gone the new one installs whatever this leaves; a
# folder it could not delete is deleted by the next update instead.
!macro deleteOldResourcesQuietly ID
  ${if} ${FileExists} "${OLD_RESOURCES}\*.*"
    StrCpy $R1 0
    deleteQuietly_${ID}:
      IntOp $R1 $R1 + 1
      !insertmacro tryDeleteOldResources ${ID}
      ${if} ${FileExists} "${OLD_RESOURCES}\*.*"
        ${if} $R1 < 3
          Sleep 1000
          Goto deleteQuietly_${ID}
        ${endIf}
        DetailPrint "Could not delete ${OLD_RESOURCES}; the next update deletes it."
      ${endIf}
  ${endIf}
  ClearErrors
!macroend

# One attempt. ID keeps the labels unique: the macro is used more than once.
!macro tryDeleteOldResources ID
  Push $R2
  Push $R3
  Push $R4
  !insertmacro oldResourcesIsLink $R2
  ${if} $R2 == 1
    # Without /r, RMDir removes the link and nothing it points to.
    RMDir "${OLD_RESOURCES}"
  ${else}
    RMDir /r "${OLD_RESOURCES}"
  ${endIf}
  ${if} $R2 == 0
  ${andIf} ${FileExists} "${OLD_RESOURCES}\*.*"
    # RMDir cannot delete a path of 260 characters or more without the \\?\
    # prefix. A network folder (\\server\share) takes \\?\UNC\server\share,
    # which NSIS's RMDir refuses and rd accepts.
    StrCpy $R2 "${OLD_RESOURCES}"
    StrCpy $R3 $R2 2
    ${if} $R3 == "\\"
      # cmd expands %NAME% even inside quotes, so rd would delete another
      # folder: such a path is left for whoever reads the message.
      StrCpy $R4 0
      findPercent_${ID}:
        StrCpy $R3 $R2 1 $R4
        ${if} $R3 != ""
        ${andIf} $R3 != "%"
          IntOp $R4 $R4 + 1
          Goto findPercent_${ID}
        ${endIf}
      ${if} $R3 == ""
        StrCpy $R2 $R2 "" 2
        nsExec::Exec '"$SYSDIR\cmd.exe" /d /c rd /s /q "\\?\UNC\$R2"'
        Pop $R3
      ${endIf}
    ${else}
      RMDir /r "\\?\$R2"
    ${endIf}
  ${endIf}
  Pop $R4
  Pop $R3
  Pop $R2
!macroend
