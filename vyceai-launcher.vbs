Option Explicit

Dim shell, fileSystem, projectFolder, batchLauncher, localAppData, logFolder, logPath, comSpec, command

Set shell = CreateObject("WScript.Shell")
Set fileSystem = CreateObject("Scripting.FileSystemObject")

' Resolve the project directory from this launcher rather than a user-specific path.
projectFolder = fileSystem.GetParentFolderName(WScript.ScriptFullName)
batchLauncher = fileSystem.BuildPath(projectFolder, "vyceai-launcher.bat")
localAppData = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")
logFolder = fileSystem.BuildPath(localAppData, "vyce-proxy")
logPath = fileSystem.BuildPath(logFolder, "launcher.log")

If Not fileSystem.FolderExists(logFolder) Then
  fileSystem.CreateFolder logFolder
End If

If Not fileSystem.FileExists(batchLauncher) Then
  shell.Popup "VyceAI could not start because its batch launcher was not found:" & vbCrLf & batchLauncher, _
    0, "VyceAI Launcher", 16
  WScript.Quit 1
End If

' Run the batch launcher hidden and noninteractively. VBS returns immediately and
' cannot determine a later Electron startup result; launcher output is in logPath.
comSpec = shell.ExpandEnvironmentStrings("%ComSpec%")
command = Quote(comSpec) & " /d /c " & Quote(Quote(batchLauncher) & " --hidden >> " & Quote(logPath) & " 2>&1")
shell.Run command, 0, False

Function Quote(value)
  Quote = """" & value & """"
End Function
