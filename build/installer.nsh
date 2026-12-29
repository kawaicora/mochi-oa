; 自定义 NSIS 安装脚本（electron-builder 自动 include 或由 nsis.include 指定）
;
; 形态：一键安装器（oneClick:true，横幅 UI 自动走完，无需点击）。
; 装完是否自动启动由模板 doStartApp + runAfterFinish 负责，本脚本不重复拉起应用。

; 安装前杀死正在运行的旧进程（主进程退出有概率残留 GPU/辅助进程）
!macro customInit
  ; 杀死所有正在运行的应用进程（包括 GPU/辅助进程）
  nsExec::ExecToLog 'taskkill /F /IM "${APP_EXECUTABLE_FILENAME}" /T'
  Pop $0
  ; 等待进程退出
  Sleep 1000
!macroend

; 装完启动交给模板一键流程（doStartApp）；此处不再 ExecShell，避免与模板重复双开。
!macro customInstall
!macroend
