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
# already shipped, so only the new installer can avoid this: it removes
# resources/, which holds the deep paths and nearly all the files, first.
#
# The rename comes before any deletion because it is all or nothing: while a
# file under resources/ is in use it fails, and the old version is left whole.
# Once deletion starts the old version cannot be put back, so if a later step
# fails the installer has to be run again. The app's data is not in $INSTDIR.

# electron-builder includes these itself only when customCheckAppRunning is not
# defined, and its _CHECK_APP_RUNNING needs them.
!include "getProcessInfo.nsh"
Var pid

# Runs just before the installer starts the old uninstaller, and when an
# uninstaller starts.
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  !ifndef BUILD_UNINSTALLER
    !insertmacro removeOldResources
  !endif
!macroend

!macro removeOldResources
  # Only a folder this app was installed in.
  ${if} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
    # What an interrupted run left behind would make the rename below fail.
    !insertmacro deleteRenamedResources leftover

    ${if} ${FileExists} "$INSTDIR\resources\*.*"
      StrCpy $R1 0
      renameResources:
        IntOp $R1 $R1 + 1
        ClearErrors
        # A shorter name, so no path under it gets longer.
        Rename "$INSTDIR\resources" "$INSTDIR\r"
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

      !insertmacro deleteRenamedResources renamed
    ${endIf}
    ClearErrors
  ${endIf}
!macroend

# ID keeps the label unique: the macro is used twice.
!macro deleteRenamedResources ID
  ${if} ${FileExists} "$INSTDIR\r\*.*"
    StrCpy $R1 0
    deleteResources_${ID}:
      IntOp $R1 $R1 + 1
      RMDir /r "$INSTDIR\r"
      ${if} ${FileExists} "$INSTDIR\r\*.*"
        # RMDir cannot delete a path of 260 characters or more without this
        # prefix. Stopping there would leave no working version, and running
        # the installer again would stop at the same file. A network folder
        # (\\server\share) is written \\?\UNC\server\share, which NSIS's RMDir
        # refuses and rd accepts.
        Push $R2
        Push $R3
        StrCpy $R2 "$INSTDIR\r"
        StrCpy $R3 $R2 2
        ${if} $R3 == "\\"
          StrCpy $R2 $R2 "" 2
          StrCpy $R2 "\\?\UNC\$R2"
          nsExec::Exec '"$SYSDIR\cmd.exe" /d /c rd /s /q "$R2"'
          Pop $R3
        ${else}
          StrCpy $R2 "\\?\$R2"
          RMDir /r "$R2"
        ${endIf}
        Pop $R3
        Pop $R2
      ${endIf}
      ${if} ${FileExists} "$INSTDIR\r\*.*"
        ${if} $R1 < 5
          Sleep 1000
          Goto deleteResources_${ID}
        ${endIf}
        DetailPrint "Could not delete $INSTDIR\r; ${PRODUCT_NAME} will not start until the installer is run again."
        # No /SD: by now the old version is already taken apart, so even a
        # silent update (electron-updater runs one) must say why the app will
        # not start, rather than quit unseen.
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Some of the old version's files could not be deleted from $INSTDIR\r.$\r$\n$\r$\nClose anything using them, then click Retry. If you cancel, ${PRODUCT_NAME} will not work until you run this installer again. Your data is not affected." IDRETRY deleteResources_${ID}
        SetErrorLevel 2
        Quit
      ${endIf}
  ${endIf}
!macroend
