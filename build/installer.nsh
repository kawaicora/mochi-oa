; 自定义 NSIS 安装脚本（electron-builder include 钩子）
;
; 形态：一键安装器（oneClick:true，横幅 UI 自动走完，无需点击）。
; 装完是否自动启动由模板 doStartApp + runAfterFinish 负责，本脚本不重复拉起应用。
;
; 步骤日志：在模板钩子点即时落盘到 %TEMP%\mochi-update\install.log（与客户端临时下载包同目录）。
; 每条记录 打开→写入→关闭，不缓冲；进程被强杀时已落盘的步骤保留，日志停在哪步即反推走到哪步。

; 写一行安装日志（追加）。$9 为临时寄存器。
!macro WriteInstallLine LINE
  ClearErrors
  FileOpen $9 "$TEMP\mochi-update\install.log" a
  IfErrors +3 0
  FileWrite $9 "${LINE}$\r$\n"
  FileClose $9
!macroend

; 安装前：建日志目录、记录启动信息、清理正在运行的旧进程（含 GPU/辅助进程）。
!macro customInit
  CreateDirectory "$TEMP\mochi-update"
  !insertmacro WriteInstallLine "=== 安装器启动 可执行文件=${APP_EXECUTABLE_FILENAME} 安装目录=$INSTDIR ==="
  ; 按映像名清理旧实例；不带 /T 递归子树（避免连带作为旧进程子进程的安装器）。
  ; 安装器临时映像名与主程序不同，/IM 本就不会匹配到安装器自身。
  nsExec::ExecToLog 'taskkill /F /IM "${APP_EXECUTABLE_FILENAME}"'
  Pop $0
  !insertmacro WriteInstallLine "旧进程清理返回码=$0"
  Sleep 1000
  !insertmacro WriteInstallLine "等待旧进程退出完成，开始安装"
!macroend

; 文件复制完成后（模板 installApplicationFiles 之后）：记录即将启动应用。
!macro customInstall
  !insertmacro WriteInstallLine "应用文件复制完成，模板即将启动应用"
!macroend
