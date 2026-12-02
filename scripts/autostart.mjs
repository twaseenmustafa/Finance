// Runs the app hidden every time this Windows user signs in.
//   npm run autostart          adds a shortcut to the Startup folder and starts the app now
//   npm run autostart -- off   removes the shortcut and stops the background app
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const mode = process.argv[2] ?? 'on';
if (process.platform !== 'win32' || !['on', 'off'].includes(mode)) {
  console.error('Windows only. Usage: npm run autostart [-- off]');
  process.exit(1);
}
const root = resolve(import.meta.dirname, '..');

// No double quotes in this script, so it survives being passed as one argument. Paths arrive as variables.
// conhost --headless runs a console program without showing a window.
const script = `
$ErrorActionPreference = 'Stop'
$link = Join-Path ([Environment]::GetFolderPath('Startup')) 'BrudOS Finance.lnk'
$running = @(Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' | Where-Object {
  $_.CommandLine -and $_.CommandLine.Contains($env:APP_SERVER) -and $_.CommandLine.Contains('--background') })
if ($env:APP_MODE -eq 'off') {
  if (Test-Path -LiteralPath $link) { Remove-Item -LiteralPath $link }
  $running | ForEach-Object { Stop-Process -Id $_.ProcessId }
  'Auto-start is off. Stopped background copies: ' + $running.Count
} else {
  $quote = [string][char]34
  $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
  $shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\\conhost.exe'
  $shortcut.Arguments = '--headless ' + $quote + $env:APP_NODE + $quote + ' --disable-warning=ExperimentalWarning ' + $quote + $env:APP_SERVER + $quote + ' --background'
  $shortcut.WorkingDirectory = $env:APP_ROOT
  $shortcut.Description = 'Finance app (BrudOS), runs hidden'
  $shortcut.Save()
  if ($running.Count -eq 0) { Start-Process -FilePath $link }
  'Auto-start is on: ' + $link
}
`;

execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
  stdio: 'inherit',
  env: { ...process.env, APP_MODE: mode, APP_ROOT: root, APP_NODE: process.execPath, APP_SERVER: join(root, 'src', 'server.mjs') },
});
