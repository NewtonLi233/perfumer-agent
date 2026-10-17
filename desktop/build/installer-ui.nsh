; User UI language decides the initial choice; other languages fall back to English.
; The ordinary language dialog lets the user override this choice before installing.
!macro perfumerMapWindowsLanguage
  IntOp $1 $0 & 0x03ff
  StrCpy $LANGUAGE 1033
  ${If} $1 == 4
    StrCpy $LANGUAGE 2052
    ${If} $0 == 1028
    ${OrIf} $0 == 3076
    ${OrIf} $0 == 5124
      StrCpy $LANGUAGE 1028
    ${EndIf}
  ${EndIf}
!macroend

!macro perfumerDefaultLanguage
  System::Call 'kernel32::GetUserDefaultUILanguage() i .r0'
  !insertmacro perfumerMapWindowsLanguage
!macroend

!macro preInit
  !insertmacro perfumerDefaultLanguage
!macroend

!macro customUnInit
  !insertmacro perfumerDefaultLanguage
!macroend

!macro customHeader
  ShowInstDetails show
  ShowUninstDetails show
  LangString perfumerPreparing 1033 "Preparing the application and included scientific components..."
  LangString perfumerPreparing 2052 "正在准备应用和内置科学计算组件…"
  LangString perfumerPreparing 1028 "正在準備應用程式與內建科學計算元件…"
  LangString perfumerPublishing 1033 "Finishing installation..."
  LangString perfumerPublishing 2052 "正在完成安装…"
  LangString perfumerPublishing 1028 "正在完成安裝…"
!macroend
