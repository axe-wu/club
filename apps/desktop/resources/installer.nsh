!include "StrFunc.nsh"
!ifdef BUILD_UNINSTALLER
  ${UnStrRep}
  !define T3StrRep '${UnStrRep}'
!else
  ${StrRep}
  !define T3StrRep '${StrRep}'
  !include "LogicLib.nsh"
  !include "FileFunc.nsh"
  !insertmacro GetParent
!endif

# Reject per-machine /allusers CLI switches up front in both installer and uninstaller before
# initMultiUser or PAGE_INSTALL_MODE can ever branch into UAC_RunElevated.
!macro ClubRejectAllUsers
  Push $0
  Push $1
  StrCpy $0 "0"
  ${If} ${isForAllUsers}
    StrCpy $0 "1"
  ${Else}
    ClearErrors
    ${GetParameters} $1
    ${GetOptions} $1 "/allusers" $1
    ${IfNot} ${Errors}
      StrCpy $0 "1"
    ${EndIf}
  ${EndIf}
  ${If} $0 == "1"
    Pop $1
    Pop $0
    ${IfNot} ${Silent}
      ${If} $LANGUAGE == 2052
        MessageBox MB_OK|MB_ICONEXCLAMATION "${PRODUCT_NAME} 仅支持当前用户模式安装和卸载，不支持 /allusers 或管理员提权模式。"
      ${ElseIf} $LANGUAGE == 1028
        MessageBox MB_OK|MB_ICONEXCLAMATION "${PRODUCT_NAME} 僅支援目前使用者模式安裝與解除安裝，不支援 /allusers 或系統管理員權限模式。"
      ${Else}
        MessageBox MB_OK|MB_ICONEXCLAMATION "${PRODUCT_NAME} only supports per-user installation and uninstallation. The /allusers option is not supported."
      ${EndIf}
    ${EndIf}
    SetErrorLevel 5
    Quit
  ${EndIf}
  Pop $1
  Pop $0
!macroend

# Lock assisted install/uninstall to per-user mode so the "all users" page is never shown
# and elevation is never triggered, even when launched from an administrator account.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!ifdef BUILD_UNINSTALLER
  !macro customUnPreInit
    !insertmacro ClubRejectAllUsers
  !macroend
!else
  !macro preInit
    !insertmacro ClubRejectAllUsers
  !macroend

  # Define installer helper functions inside customHeader (expanded after multiUser.nsh and
  # assistedInstaller.nsh) so $perUserInstallationFolder, FileFunc.nsh, and StrContains.nsh
  # are all in scope.
  !macro customHeader
    # Normalize a path by stripping trailing backslashes ("D:\Club\" -> "D:\Club", "D:\" -> "D:").
    # Stack: push path -> Call ClubTrimTrailingSlashes -> pop trimmed
    Function ClubTrimTrailingSlashes
      Exch $R0
      Push $R1
      trim_loop:
        StrCmp $R0 "" trim_done
        StrCpy $R1 $R0 1 -1
        StrCmp $R1 "\" 0 trim_done
        StrCpy $R0 $R0 -1
        Goto trim_loop
      trim_done:
        Pop $R1
        Exch $R0
    FunctionEnd

    # Single source of truth for the final interactive installation directory (shared by
    # customDirectoryLeave and instFilesPre). Preserves an already-registered per-user
    # InstallLocation verbatim; otherwise ensures the path contains ${APP_FILENAME}.
    # Stack: push rawDir -> Call ClubResolveTargetInstallDir -> pop resolvedDir
    Function ClubResolveTargetInstallDir
      Exch $R0
      Push $R1
      Push $R2

      Push "$R0"
      Call ClubTrimTrailingSlashes
      Pop $R1

      ${If} $perUserInstallationFolder != ""
        Push "$perUserInstallationFolder"
        Call ClubTrimTrailingSlashes
        Pop $R2
        StrCmp $R1 $R2 resolve_done
      ${EndIf}

      ${StrContains} $R2 "${APP_FILENAME}" "$R1"
      ${If} $R2 == ""
        StrCpy $R1 "$R1\${APP_FILENAME}"
      ${EndIf}

      resolve_done:
        StrCpy $R0 "$R1"
        Pop $R2
        Pop $R1
        Exch $R0
    FunctionEnd

    # Probe whether $R0 (or its nearest existing ancestor directory) is writable by the
    # current user without leaving any directory or temporary file behind.
    # Stack: push targetDir -> Call ClubCheckDirWritable -> pop result ("1" writable, "0" not writable)
    Function ClubCheckDirWritable
      Exch $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4

      Push "$R0"
      Call ClubTrimTrailingSlashes
      Pop $R1

      find_existing_dir:
        StrCmp $R1 "" not_writable
        StrLen $R3 $R1
        StrCpy $R2 "$R1"
        ${If} $R3 == 2
          StrCpy $R4 $R1 1 1
          ${If} $R4 == ":"
            StrCpy $R2 "$R1\"
          ${EndIf}
        ${EndIf}

        # GetFileAttributes returns -1 if missing, or a bitmask with 0x10 (FILE_ATTRIBUTE_DIRECTORY)
        # for directories (including empty drive roots where IfFileExists "$dir\*.*" would fail).
        System::Call 'kernel32::GetFileAttributes(t r12)i.r13'
        ${If} $R3 != -1
          IntOp $R3 $R3 & 0x10
          ${If} $R3 == 0
            Goto not_writable
          ${EndIf}
          Goto test_write
        ${EndIf}

        ${GetParent} "$R1" $R4
        StrCmp $R4 "" not_writable
        StrCmp $R4 $R1 not_writable
        StrCpy $R1 "$R4"
        Goto find_existing_dir

      test_write:
        ClearErrors
        GetTempFileName $R3 "$R2"
        ${If} ${Errors}
        ${OrIf} $R3 == ""
          ClearErrors
          Goto not_writable
        ${EndIf}

        ClearErrors
        FileOpen $R4 "$R3" w
        ${If} ${Errors}
          Delete "$R3"
          ClearErrors
          Goto not_writable
        ${EndIf}
        FileClose $R4
        Delete "$R3"
        StrCpy $R0 "1"
        Goto done

      not_writable:
        StrCpy $R0 "0"

      done:
        Pop $R4
        Pop $R3
        Pop $R2
        Pop $R1
        Exch $R0
    FunctionEnd

    # Protect unrelated user files from uninstaller RMDir /r $INSTDIR:
    # allow targetDir only if it matches the already-registered per-user InstallLocation,
    # does not exist yet, or is an existing empty non-root directory.
    # Stack: push targetDir -> Call ClubCheckDirSafeForInstall -> pop result ("1" safe, "0" unsafe)
    Function ClubCheckDirSafeForInstall
      Exch $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4

      Push "$R0"
      Call ClubTrimTrailingSlashes
      Pop $R1
      StrCmp $R1 "" dir_unsafe

      ${If} $perUserInstallationFolder != ""
        Push "$perUserInstallationFolder"
        Call ClubTrimTrailingSlashes
        Pop $R2
        StrCmp $R1 $R2 dir_safe
      ${EndIf}

      StrLen $R3 $R1
      StrCpy $R2 "$R1"
      ${If} $R3 == 2
        StrCpy $R4 $R1 1 1
        ${If} $R4 == ":"
          Goto dir_unsafe
        ${EndIf}
      ${EndIf}

      System::Call 'kernel32::GetFileAttributes(t r12)i.r13'
      ${If} $R3 == -1
        Goto dir_safe
      ${EndIf}

      IntOp $R3 $R3 & 0x10
      ${If} $R3 == 0
        Goto dir_unsafe
      ${EndIf}

      ClearErrors
      FindFirst $R3 $R4 "$R2\*.*"
      ${If} ${Errors}
        ClearErrors
        Goto dir_unsafe
      ${EndIf}
      check_entry:
        StrCmp $R4 "" dir_empty
        StrCmp $R4 "." next_entry
        StrCmp $R4 ".." next_entry
        FindClose $R3
        Goto dir_unsafe
      next_entry:
        FindNext $R3 $R4
        Goto check_entry
      dir_empty:
        FindClose $R3
        Goto dir_safe

      dir_safe:
        StrCpy $R0 "1"
        Goto check_done

      dir_unsafe:
        StrCpy $R0 "0"

      check_done:
        Pop $R4
        Pop $R3
        Pop $R2
        Pop $R1
        Exch $R0
    FunctionEnd
  !macroend

  # Keep silent installs/upgrades strictly per-user and refuse unwritable or non-empty
  # unrelated targets before uninstalling any existing installation.
  !macro customInit
    !ifndef INSTALL_MODE_PER_ALL_USERS
      !ifndef ONE_CLICK
        ${If} $hasPerMachineInstallation == "1"
        ${OrIf} $installMode != "CurrentUser"
          StrCpy $hasPerMachineInstallation "0"
          !insertmacro setInstallModePerUser
        ${EndIf}
      !endif
    !endif
    ${If} ${Silent}
      Push "$INSTDIR"
      Call ClubCheckDirWritable
      Pop $0
      ${If} $0 != "1"
        DetailPrint "Installation directory is not writable without administrator privileges: $INSTDIR"
        SetErrorLevel 5
        Quit
      ${EndIf}
      Push "$INSTDIR"
      Call ClubCheckDirSafeForInstall
      Pop $0
      ${If} $0 != "1"
        DetailPrint "Refusing to install into an existing non-empty directory: $INSTDIR"
        SetErrorLevel 183
        Quit
      ${EndIf}
    ${EndIf}
  !macroend

  !macro ClubShowDirNotWritableMessage dirVar
    ${If} $LANGUAGE == 2052
      MessageBox MB_OK|MB_ICONEXCLAMATION "无法写入所选安装目录：$\r$\n${dirVar}$\r$\n$\r$\n${PRODUCT_NAME} 仅以当前用户权限安装，不请求管理员权限。请改选当前用户可写的目录（例如默认目录或其他磁盘下的文件夹）。"
    ${ElseIf} $LANGUAGE == 1028
      MessageBox MB_OK|MB_ICONEXCLAMATION "無法寫入所選安裝目錄：$\r$\n${dirVar}$\r$\n$\r$\n${PRODUCT_NAME} 僅以目前使用者權限安裝，不請求系統管理員權限。請改選目前使用者可寫入的目錄（例如預設目錄或其他磁碟下的資料夾）。"
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "Cannot write to the selected installation folder:$\r$\n${dirVar}$\r$\n$\r$\n${PRODUCT_NAME} installs for the current user without administrator privileges. Please choose a folder your account can write to (for example, the default folder or a folder on another drive)."
    ${EndIf}
  !macroend

  !macro ClubShowDirNotEmptyMessage dirVar
    ${If} $LANGUAGE == 2052
      MessageBox MB_OK|MB_ICONEXCLAMATION "目标安装目录已包含其他文件：$\r$\n${dirVar}$\r$\n$\r$\n卸载或更新 ${PRODUCT_NAME} 时会清空整个安装目录。为避免误删您的文件，请选择空文件夹或新建子文件夹。"
    ${ElseIf} $LANGUAGE == 1028
      MessageBox MB_OK|MB_ICONEXCLAMATION "目標安裝目錄已包含其他檔案：$\r$\n${dirVar}$\r$\n$\r$\n解除安裝或更新 ${PRODUCT_NAME} 時會清空整個安裝目錄。為避免誤刪您的檔案，請選擇空資料夾或新建子資料夾。"
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "The target installation folder is not empty:$\r$\n${dirVar}$\r$\n$\r$\nUpdating or uninstalling ${PRODUCT_NAME} removes all files in the installation folder. Please choose an empty folder or a new subfolder to keep your existing files safe."
    ${EndIf}
  !macroend

  # Validate write access and non-empty directory safety when leaving the directory selection
  # page (before instFilesPre and before uninstallOldVersion).
  !macro customDirectoryLeave
    Push $0
    Push $1
    Push "$INSTDIR"
    Call ClubResolveTargetInstallDir
    Pop $1
    Push "$1"
    Call ClubCheckDirWritable
    Pop $0
    ${If} $0 != "1"
      Pop $1
      Pop $0
      !insertmacro ClubShowDirNotWritableMessage "$INSTDIR"
      Abort
    ${EndIf}
    Push "$1"
    Call ClubCheckDirSafeForInstall
    Pop $0
    ${If} $0 != "1"
      !insertmacro ClubShowDirNotEmptyMessage "$1"
      Pop $1
      Pop $0
      Abort
    ${EndIf}
    Pop $1
    Pop $0
  !macroend

  # Resolve final $INSTDIR and enforce the same writability/non-empty checks immediately before
  # instfiles runs, covering non-silent --updated flows where skipPageIfUpdated skips the
  # directory page.
  !macro customInstFilesPre
    Push "$INSTDIR"
    Call ClubResolveTargetInstallDir
    Pop $INSTDIR
    Push $0
    Push "$INSTDIR"
    Call ClubCheckDirWritable
    Pop $0
    ${If} $0 != "1"
      Pop $0
      !insertmacro ClubShowDirNotWritableMessage "$INSTDIR"
      SetErrorLevel 5
      Quit
    ${EndIf}
    Push "$INSTDIR"
    Call ClubCheckDirSafeForInstall
    Pop $0
    ${If} $0 != "1"
      Pop $0
      !insertmacro ClubShowDirNotEmptyMessage "$INSTDIR"
      SetErrorLevel 183
      Quit
    ${EndIf}
    Pop $0
  !macroend
!endif

!macro customAppRunningMessages
  Push $0
  Push $1
  ${If} $IsPowerShellAvailable == 0
    System::Call 'kernel32::SetEnvironmentVariable(t "T3CODE_INSTALL_DIR", t "$INSTDIR")'
    nsExec::ExecToStack `"$PowerShellPath" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ExecutablePath -and [IO.Path]::GetDirectoryName($$_.ExecutablePath) -eq $$env:T3CODE_INSTALL_DIR } | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($$_.ExecutablePath) } | Where-Object { $$_ -in 'T3 Code (Alpha)', 'T3 Code (Beta)', 'T3 Code (Nightly)' } | Select-Object -First 1 | ForEach-Object { [Console]::Write($$_) }"`
    Pop $0
    Pop $1
    System::Call 'kernel32::SetEnvironmentVariable(t "T3CODE_INSTALL_DIR", p 0)'
    ${If} $0 == 0
      ${If} $1 == "T3 Code (Alpha)"
      ${OrIf} $1 == "T3 Code (Beta)"
      ${OrIf} $1 == "T3 Code (Nightly)"
        ${T3StrRep} $appRunningMessage $appRunningMessage "${PRODUCT_NAME}" $1
        ${T3StrRep} $appClosingMessage $appClosingMessage "${PRODUCT_NAME}" $1
        ${T3StrRep} $appCannotBeClosedMessage $appCannotBeClosedMessage "${PRODUCT_NAME}" $1
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro customInstall
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif
!macroend
