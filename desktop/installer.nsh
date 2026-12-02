; Vocatrya NSIS customizations.
; Uninstall must remove application binaries and shortcuts only.
; Persistent user data lives under %LOCALAPPDATA%\Vocatrya and is never deleted here.

!macro customUnInit
  ; Intentionally empty: do not taskkill node.exe or electron.exe globally.
!macroend

!macro customUnInstall
  ; Do not remove $LOCALAPPDATA\Vocatrya (database, secrets, files, backups, logs).
!macroend

; Cross-volume upgrade safety for customRemoveFiles.
; Upstream uninstaller.nsh runs `un.atomicRMDir` when `--updated` is passed,
; renaming every file in `$INSTDIR` into `$PLUGINSDIR\old-install`. When the
; user installed Vocatrya onto a non-system volume (e.g. G:\Vocatrya) while
; %TEMP% ($PLUGINSDIR) lives on C:\, NSIS `Rename` (Win32 MoveFile) fails
; across volumes with ERROR_NOT_SAME_DEVICE and aborts every upgrade with exit
; code 2. Keep atomic rename on same-volume upgrades; on cross-volume upgrades
; verify the executable is unlocked and remove `$INSTDIR` directly.
!macro customRemoveFiles
  ${if} ${isUpdated}
    StrCpy $0 $INSTDIR 2
    StrCpy $1 $PLUGINSDIR 2
    ${if} $0 == $1
      CreateDirectory "$PLUGINSDIR\old-install"

      Push ""
      Call un.atomicRMDir
      Pop $R0

      ${if} $R0 != 0
        DetailPrint "File is busy, aborting: $R0"

        # Attempt to restore previous directory
        Push ""
        Call un.restoreFiles
        Pop $R0

        Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
      ${endif}
    ${else}
      DetailPrint `Cross-volume update ($0 vs $1): skipping cross-drive rename into TEMP.`
      ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        ClearErrors
        FileOpen $2 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" a
        ${if} ${Errors}
          DetailPrint `Application executable is still locked: $INSTDIR\${APP_EXECUTABLE_FILENAME}`
          Abort `Application executable is busy.`
        ${endif}
        FileClose $2
      ${endif}
    ${endif}
  ${endif}

  # Move out of $INSTDIR so it can be removed
  SetOutPath $TEMP
  RMDir /r $INSTDIR
!macroend

; Silent-safe old-version uninstall failure handling.
; Upstream installUtil.nsh handleUninstallResult ends with
;   MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
; which carries no /SD, so a failed old uninstaller (observed: intermittent
; exit code 2 on in-place upgrades) blocks a `/S` silent install forever on a
; dialog nobody can dismiss. Defining customUnInstallCheck /
; customUnInstallCheckCurrentUser replaces that block for both registry passes
; with identical semantics plus /SD IDOK: silent mode auto-answers, logs the
; code, sets exit level 2 and quits - a safe failure that needs no interaction.
; Interactive installs still show the same dialog. The old uninstaller always
; runs with /KEEP_APP_DATA and --updated, so %LOCALAPPDATA%\Vocatrya survives.
!macro vocatryaHandleOldUninstallResult
  IfErrors 0 +3
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    Return

  ${if} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
    SetErrorLevel 2
    Quit
  ${endif}
!macroend

!macro customUnInstallCheck
  !insertmacro vocatryaHandleOldUninstallResult
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro vocatryaHandleOldUninstallResult
!macroend
