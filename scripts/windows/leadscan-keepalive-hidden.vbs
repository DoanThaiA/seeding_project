' Started by the "LeadscanWorker" scheduled task (see install-leadscan-autostart.ps1).
' Runs leadscan-keepalive.ps1 with no console window and waits for it, so Task Scheduler sees it as running
' and does not start a second copy on its next 5-minute repetition.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(fso.GetParentFolderName(here))
sh.CurrentDirectory = root
code = sh.Run("powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & here & "\leadscan-keepalive.ps1"" -Root """ & root & """", 0, True)
WScript.Quit code
