; User UI language decides the initial choice; other languages fall back to English.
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

; The welcome page says what is installed, and how long it takes, before anything is written.
!macro customWelcomePage
  !insertmacro skipPageIfUpdated
  !define MUI_WELCOMEPAGE_TITLE "$(perfumerWelcomeTitle)"
  !define MUI_WELCOMEPAGE_TEXT "$(perfumerWelcomeText)"
  !insertmacro MUI_PAGE_WELCOME
!macroend

; Inserted directly before the install page: its header keeps the time estimate in
; view for the whole installation, and the finish page describes the first launch.
!macro customPageAfterChangeDir
  !define MUI_PAGE_HEADER_TEXT "$(perfumerInstallingTitle)"
  !define MUI_PAGE_HEADER_SUBTEXT "$(perfumerInstallingText)"
  !define MUI_FINISHPAGE_TITLE "$(perfumerFinishTitle)"
  !define MUI_FINISHPAGE_TEXT "$(perfumerFinishText)"
  !define MUI_FINISHPAGE_TEXT_LARGE
!macroend

!macro customHeader
  ; Render text at the display's own resolution instead of a scaled bitmap.
  ManifestDPIAware true
  ; The language files default to legacy dialog fonts; use the current system UI faces.
  SetFont /LANG=1033 "Segoe UI" 9
  SetFont /LANG=2052 "Microsoft YaHei UI" 9
  SetFont /LANG=1028 "Microsoft JhengHei UI" 9
  ShowInstDetails show
  ShowUninstDetails show
  LangString perfumerWelcomeTitle 1033 "Welcome to Perfumer"
  LangString perfumerWelcomeTitle 2052 "欢迎安装 Perfumer"
  LangString perfumerWelcomeTitle 1028 "歡迎安裝 Perfumer"
  LangString perfumerWelcomeText 1033 "Setup installs Perfumer together with its scientific computing environment: a Python runtime and the Perfumer relaxation and band models.$\r$\n$\r$\nBuilding this environment writes a large number of files and may take ten minutes or more, depending on your disk and security software. Please keep this window open until it finishes.$\r$\n$\r$\nClick Next to continue."
  LangString perfumerWelcomeText 2052 "安装程序将安装 Perfumer 及其内置的科学计算环境：Python 运行环境，以及 Perfumer 弛豫模型与能带模型。$\r$\n$\r$\n构建该环境需要写入大量文件，可能需要十几分钟，具体取决于磁盘速度与安全软件。安装期间请保持此窗口打开。$\r$\n$\r$\n点击“下一步”继续。"
  LangString perfumerWelcomeText 1028 "安裝程式將安裝 Perfumer 及其內建的科學計算環境：Python 執行環境，以及 Perfumer 弛豫模型與能帶模型。$\r$\n$\r$\n建置該環境需要寫入大量檔案，可能需要十幾分鐘，實際時間取決於磁碟速度與安全軟體。安裝期間請保持此視窗開啟。$\r$\n$\r$\n點選「下一步」繼續。"
  LangString perfumerInstallingTitle 1033 "Installing Perfumer"
  LangString perfumerInstallingTitle 2052 "正在安装 Perfumer"
  LangString perfumerInstallingTitle 1028 "正在安裝 Perfumer"
  LangString perfumerInstallingText 1033 "Building the scientific environment. This may take ten minutes or more; please keep this window open."
  LangString perfumerInstallingText 2052 "正在构建科学计算环境，可能需要十几分钟，请勿关闭此窗口。"
  LangString perfumerInstallingText 1028 "正在建置科學計算環境，可能需要十幾分鐘，請勿關閉此視窗。"
  LangString perfumerFinishTitle 1033 "Perfumer is installed"
  LangString perfumerFinishTitle 2052 "Perfumer 已安装"
  LangString perfumerFinishTitle 1028 "Perfumer 已安裝"
  LangString perfumerFinishText 1033 "Perfumer and its scientific environment are ready.$\r$\n$\r$\nThe first launch opens Getting started, where you connect a chat model. Quantum ESPRESSO is optional and can be installed there when needed; building that environment also takes ten minutes or more.$\r$\n$\r$\nClick Finish to close Setup."
  LangString perfumerFinishText 2052 "Perfumer 及其科学计算环境已就绪。$\r$\n$\r$\n首次启动会打开“首次配置”，引导您接入对话模型。Quantum ESPRESSO 为可选组件，需要时可在其中安装，构建该环境同样需要十几分钟。$\r$\n$\r$\n点击“完成”关闭安装程序。"
  LangString perfumerFinishText 1028 "Perfumer 及其科學計算環境已就緒。$\r$\n$\r$\n首次啟動會開啟「首次設定」，引導您接入對話模型。Quantum ESPRESSO 為選用元件，需要時可在其中安裝，建置該環境同樣需要十幾分鐘。$\r$\n$\r$\n點選「完成」關閉安裝程式。"
  LangString perfumerPreparing 1033 "Building the scientific environment (Python runtime and models). This may take ten minutes or more..."
  LangString perfumerPreparing 2052 "正在构建科学计算环境（Python 运行环境与模型），可能需要十几分钟，请耐心等待…"
  LangString perfumerPreparing 1028 "正在建置科學計算環境（Python 執行環境與模型），可能需要十幾分鐘，請耐心等候…"
  LangString perfumerPublishing 1033 "Finishing installation..."
  LangString perfumerPublishing 2052 "正在完成安装…"
  LangString perfumerPublishing 1028 "正在完成安裝…"
!macroend
