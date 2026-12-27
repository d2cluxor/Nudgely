# Asset management policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name>                                     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 5.9, 5.10, 5.11, 5.12, 5.13, 7.10, 7.14, 8.10. SOC 2 CC6.1, CC6.5, C1.1, C1.2.

## 1. Inventory

- Every asset that stores or processes Nudgely or brand data is listed in
  [../asset-inventory.md](../asset-inventory.md) with an owner.
- Assets include: servers, databases, backups, code repositories, vendor accounts, domains,
  laptops and phones used for work, and important documents.
- The security lead updates the inventory when something is added or removed, and checks it in
  full every quarter (console task "Risk register review" includes this check).

## 2. Asset owners

Each asset has one named owner who decides who gets access, keeps it patched or renewed, and
answers the access review for it.

## 3. Data classes

We use four classes. The data inventory in the security plan (§14, D1–D13) maps to them.

| Class            | Examples                                                                                                                                                          | Handling rules                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **Secret**       | Provider tokens (Meta, Shopify, Razorpay, helpdesk keys), webhook secrets, `LOCAL_KEK_BASE64`, `BETTER_AUTH_SECRET`, API key pepper, database passwords, SSH keys | Encrypted at rest (field-level for tokens); never logged; only in `.env.local` (mode 600), the vault table or the password manager |
| **Confidential** | Shopper personal data (D1–D6), staff accounts (D7), audit logs (D10), brand business data, backups                                                                | Only inside Nudgely systems; access by role; exported only for a task and deleted after                                            |
| **Internal**     | Source code, plans, these policies, aggregated analytics without personal data                                                                                    | Shared within the team; not posted publicly without approval                                                                       |
| **Public**       | Marketing site, `/privacy`, `/terms`, `/security`, API docs                                                                                                       | Approved before publishing                                                                                                         |

## 4. Labelling

- Documents: put the class in the header when it is Confidential or Secret (for example
  "Confidential — Nudgely and <brand>").
- Data exports from the product carry the brand name and export date in the file name.
- Database tables are not labelled one by one; the class follows the data inventory.

## 5. Handling and transfer

- Confidential data moves only over encrypted channels (HTTPS, SSH). Never by personal email or
  USB stick.
- Sharing with a third party needs a contract that covers it (see `vendor-and-subprocessor.md`).
- Data exports for brands come from the product (contact data export in
  `packages/db/src/data-access.ts`), which logs each export without the personal data itself.

## 6. Removable media

Do not copy Confidential or Secret data to USB drives or external disks. If a restore needs one
in an emergency, it must be encrypted and wiped afterwards; note it in the incident record.

## 7. Return of assets

When a person leaves, they return company devices and delete company data from personal devices
on their last day, and confirm it in writing (`hr-security.md` §5).

## 8. Disposal

- **Laptops and phones:** wipe with the operating system's secure erase (encrypted disks make
  this reliable) before re-use, sale or recycling. Record the date and method in the inventory.
- **Servers:** when a VPS is retired, delete its disks and snapshots in the provider console and
  record it. The provider's disk disposal is inherited (see `../subprocessors.md`).
- **Backups:** expire on schedule (`business-continuity-and-backup.md` §3).
- **Data in the database:** deleted per `data-retention-and-deletion.md`.
- **Paper:** avoid printing Confidential data. Shred if printed.
