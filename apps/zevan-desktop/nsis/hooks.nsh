; Zevan NSIS installer hooks for optional user PATH registration via `zevan.exe`.
; Delegates HKCU\Environment\Path edits to `zevan.exe` so long PATH values (>1024 chars)
; are preserved without NSIS string truncation.

; Predefine LCIDs because Tauri includes installerHooks before MUI_LANGUAGE loads language files.
!define /ifndef LANG_ENGLISH 1033
!define /ifndef LANG_SIMPCHINESE 2052
!define /ifndef LANG_TRADCHINESE 1028
!define /ifndef LANG_JAPANESE 1041
!define /ifndef LANG_KOREAN 1042
!define /ifndef LANG_GERMAN 1031
!define /ifndef LANG_FRENCH 1036
!define /ifndef LANG_SPANISH 1034

LangString ZevanAddCliToPath ${LANG_ENGLISH} "Add zevan CLI to PATH (recommended)"
LangString ZevanAddCliToPath ${LANG_SIMPCHINESE} "将 zevan 命令行工具加入 PATH（推荐）"
LangString ZevanAddCliToPath ${LANG_TRADCHINESE} "將 zevan 命令列工具加入 PATH（推薦）"
LangString ZevanAddCliToPath ${LANG_JAPANESE} "zevan CLI を PATH に追加（推奨）"
LangString ZevanAddCliToPath ${LANG_KOREAN} "zevan CLI를 PATH에 추가(권장)"
LangString ZevanAddCliToPath ${LANG_GERMAN} "zevan-CLI zu PATH hinzufügen (empfohlen)"
LangString ZevanAddCliToPath ${LANG_FRENCH} "Ajouter la CLI zevan au PATH (recommandé)"
LangString ZevanAddCliToPath ${LANG_SPANISH} "Añadir la CLI zevan al PATH (recomendado)"

; Follow the OS display language in the uninstaller when displayLanguageSelector is false.
!ifmacrodef MUI_UNGETLANGUAGE
  !macroundef MUI_UNGETLANGUAGE
  !macro MUI_UNGETLANGUAGE
    !if "${DISPLAYLANGUAGESELECTOR}" == "true"
      !insertmacro MUI_LANGDLL_VARIABLES
      ReadRegStr $mui.LangDLL.RegistryLanguage "${MUI_LANGDLL_REGISTRY_ROOT}" "${MUI_LANGDLL_REGISTRY_KEY}" "${MUI_LANGDLL_REGISTRY_VALUENAME}"
      ${If} $mui.LangDLL.RegistryLanguage == ""
        !insertmacro MUI_LANGDLL_DISPLAY
      ${Else}
        StrCpy $LANGUAGE $mui.LangDLL.RegistryLanguage
      ${EndIf}
    !endif
  !macroend
!endif

Var ZevanPathCheckbox
Var ZevanPathCheckboxState

!macro NSIS_HOOK_PREFINISHPAGE
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW ZevanFinishShow
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE ZevanFinishLeave

  Function ZevanFinishShow
    StrCpy $ZevanPathCheckbox 0
    ${If} ${RebootFlag}
      Return
    ${EndIf}

    ${NSD_CreateCheckbox} 120u 130u 195u 12u "$(ZevanAddCliToPath)"
    Pop $ZevanPathCheckbox
    SetCtlColors $ZevanPathCheckbox "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"
    !ifndef MUI_FORCECLASSICCONTROLS
    ${If} ${IsHighContrastModeActive}
    !endif
      System::Call 'UXTHEME::SetWindowTheme(p$ZevanPathCheckbox,w" ",w" ")'
    !ifndef MUI_FORCECLASSICCONTROLS
    ${EndIf}
    !endif
    SendMessage $ZevanPathCheckbox ${BM_SETCHECK} ${BST_CHECKED} 0
  FunctionEnd

  Function ZevanFinishLeave
    ${If} $ZevanPathCheckbox <> 0
      SendMessage $ZevanPathCheckbox ${BM_GETCHECK} 0 0 $ZevanPathCheckboxState
      ${If} $ZevanPathCheckboxState = ${BST_CHECKED}
        ${If} ${FileExists} "$INSTDIR\zevan.exe"
          nsExec::ExecToLog '"$INSTDIR\zevan.exe" __path-install "$INSTDIR"'
          Pop $R0
          ${If} $R0 != "0"
            DetailPrint "Zevan PATH helper returned $R0"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
  FunctionEnd
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
    ${If} $UpdateMode <> 1
      ClearErrors
      ${GetOptions} $CMDLINE "/NOADDTOPATH" $R0
      ${If} ${Errors}
        ClearErrors
        ${If} ${FileExists} "$INSTDIR\zevan.exe"
          nsExec::ExecToLog '"$INSTDIR\zevan.exe" __path-install "$INSTDIR"'
          Pop $R0
          ${If} $R0 != "0"
            DetailPrint "Zevan PATH helper returned $R0"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ; Notify Windows Shell so desktop, Start menu, and taskbar icon caches refresh immediately on overwrite installs
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "$INSTDIR\${MAINBINARYNAME}.exe", p 0)'
  ${EndIf}
  ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
    System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "$DESKTOP\${PRODUCTNAME}.lnk", p 0)'
  ${EndIf}
  ${If} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "$SMPROGRAMS\${PRODUCTNAME}.lnk", p 0)'
  ${EndIf}
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ${If} ${FileExists} "$INSTDIR\zevan.exe"
      nsExec::ExecToLog '"$INSTDIR\zevan.exe" __path-uninstall "$INSTDIR"'
      Pop $R0
      ${If} $R0 != "0"
        DetailPrint "Zevan PATH helper returned $R0"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
