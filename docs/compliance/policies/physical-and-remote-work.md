# Physical security and remote work policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name>                                     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 6.7, 7.1–7.14, 8.1. SOC 2 CC6.4, CC6.5, CC6.7.

## 1. Where our data physically is

- **Production server and its disks:** in the hosting provider's data centre
  (`<hosting provider, data centre location>`). Physical security (perimeter, entry control,
  guards, CCTV, fire, power, cooling, cabling, hardware maintenance and disk disposal) is the
  provider's job. We rely on their published certifications (<provider's ISO 27001 or SOC 2
  report — record name and date>) and check them in the yearly vendor review.
- **Off-server backups:** at the backup remote's data centre (same approach).
- **Code:** GitHub (same approach).
- **No office** holds servers or production data today. If an office opens, extend this policy
  (locked room for any equipment, visitor log, clear desk).

## 2. Remote work rules

1. Work from a private place where others cannot read your screen. Use a privacy screen in public.
2. Never leave a laptop unlocked or unattended in public. Lock it away at home when not in use.
3. Use your own home network or a phone hotspot. On public Wi-Fi, rely on HTTPS only and avoid
   admin tasks (SSH, console) unless on a trusted VPN.
4. Do not let family or friends use a work device.
5. No printing of Confidential data at home.
6. Clear screen: auto-lock after 5 minutes; lock manually when stepping away.

## 3. Laptops

| Rule                                                | How we check it                                                             |
| --------------------------------------------------- | --------------------------------------------------------------------------- |
| Full-disk encryption on                             | Laptop management report (gap G-06) or a screenshot per device each quarter |
| Supported OS with updates within 14 days            | Same                                                                        |
| Screen lock ≤ 5 minutes, password or biometric      | Same                                                                        |
| Built-in malware protection on (Defender, XProtect) | Same                                                                        |
| Firewall on                                         | Same                                                                        |
| Password manager installed                          | Onboarding record                                                           |
| Listed in `../asset-inventory.md` with owner        | Quarterly inventory check                                                   |

Personal laptops may be used for work only if they meet the same rules and are listed. Company
data is removed when the person leaves.

## 4. Phones

- Phones with the Nudgely phone app, authenticator apps, or work email need a screen lock and
  current OS updates.
- A lost phone with the Nudgely app: sign it out from Settings → Phone app ("Sign out this
  phone") or "sign out everywhere" at once, and report it. Phone tokens are stored only as
  hashes; a phone stays linked at most 90 days (README "Phone app").
- A lost phone with an authenticator app: use backup codes, then reset two-step sign-in and
  report it.

## 5. Loss or theft

Report at once to the security lead. The security lead revokes sessions, SSH keys and tokens the
device held, and records an incident (Sev 3, or Sev 2 if the device had SSH access or unencrypted
data).

## 6. Disposal

See `asset-management.md` §8.
