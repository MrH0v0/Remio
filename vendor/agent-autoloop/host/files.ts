// POSIX modes do not protect Windows secrets. A private directory gives new files only the owner's and SYSTEM's access.
import { chmodSync, mkdirSync } from "node:fs";
import { findOnPath, powershell, psQuote } from "./command.ts";

export function privateDirectory(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") return chmodSync(directory, 0o700);
  // Remio: prefer PowerShell 7 for directory ACLs when available. Windows PowerShell 5.1
  // can hang during non-interactive startup. Both paths apply the same protected ACL.
  const pwsh = findOnPath("pwsh", [".exe"]);
  powershell(`
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $folder = ${psQuote(directory)}
    # Setting even the same owner needs the right to take ownership, which a data drive's Modify doesn't give.
    $core = $PSVersionTable.PSEdition -eq 'Core'
    $current = if ($core) {
      [IO.FileSystemAclExtensions]::GetAccessControl([IO.DirectoryInfo]$folder, [Security.AccessControl.AccessControlSections]::Owner)
    } else {
      [IO.Directory]::GetAccessControl($folder, 'Owner')
    }
    if ($current.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value) {
      $acl.SetOwner($owner)
    }
    foreach ($sid in @($owner, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    if ($core) {
      [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]$folder, $acl)
    } else {
      [IO.Directory]::SetAccessControl($folder, $acl)
    }
  `, pwsh ?? undefined);
}
