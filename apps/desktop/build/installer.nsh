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
    # What an interrupted run left behind.
    ${if} ${FileExists} "${OLD_RESOURCES}\*.*"
      ${if} ${FileExists} "$INSTDIR\resources\*.*"
        # The installed version is whole, so this is a stale copy.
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
  RMDir /r "${OLD_RESOURCES}"
  ${if} ${FileExists} "${OLD_RESOURCES}\*.*"
    # RMDir cannot delete a path of 260 characters or more without the \\?\
    # prefix. A network folder (\\server\share) takes \\?\UNC\server\share,
    # which NSIS's RMDir refuses and rd accepts.
    Push $R2
    Push $R3
    Push $R4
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
    Pop $R4
    Pop $R3
    Pop $R2
  ${endIf}
!macroend
