# Vendor and sub-processor policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name>                                     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 5.19–5.23. SOC 2 CC9.2, CC2.3.

## 1. Two kinds of third party

1. **Our sub-processors and vendors** — services Nudgely chooses and pays for to run the
   product (hosting, email, AI, push). We are responsible for choosing and reviewing them.
2. **Brand-connected services** — services the brand chooses and connects with its own account
   (its Shopify store, Meta WhatsApp Business account, Razorpay keys, MSG91 account, helpdesk,
   Shiprocket, GoKwik, Shopflo, Judge.me, Nector). The brand has the contract with them. We
   protect the keys and data in transit, and list them so brands know where data goes.

Both are listed in [../subprocessors.md](../subprocessors.md).

## 2. Before we start using a new vendor

The person who wants the vendor fills in a short check, and the security lead approves:

| Question                                                        | Minimum for vendors that touch personal data                                                  |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| What data will they get? Which classes (`asset-management.md`)? | Written down                                                                                  |
| Where is data stored and processed?                             | Known; India preferred; outside India only if not on a restricted list [EXT-VERIFY DPDP s.16] |
| Do they have SOC 2 Type II or ISO 27001?                        | Preferred; else a security questionnaire                                                      |
| Is there a DPA or data protection terms?                        | Required                                                                                      |
| Do they offer two-factor and roles on their console?            | Required                                                                                      |
| How do they tell us about breaches, and how fast?               | Written in their terms                                                                        |
| Can we export and delete our data when we leave?                | Required                                                                                      |
| Do they use sub-processors themselves?                          | List link recorded                                                                            |

Record the answers in the vendor's row in `../subprocessors.md` and keep a copy of the terms or
report in `<compliance drive folder>`.

## 3. Contracts

- Accept or sign the vendor's DPA before sending personal data.
- For brands: our own DPA (planned, security plan §20) lists our sub-processors and promises 30
  days' notice of a new one, with a right to object.

## 4. Yearly review

Console task "Vendor and sub-processor review" (C11). For each vendor that touches Confidential data:

1. Download the latest SOC 2 / ISO certificate or report, or re-send the questionnaire.
2. Check for breaches announced in the last year.
3. Check that only current staff have access to our account on their console (part of the
   quarterly access review too).
4. Check the data they hold is still needed.
5. Note the result (keep / watch / replace) in the task, with the files attached.

## 5. Changes and exit

- When a vendor changes terms, region or ownership, the security lead re-checks it.
- When we stop using a vendor: delete our data in their system, revoke keys, remove the vendor
  from the list, and tell brands if it was a sub-processor.

## 6. Cloud services

Our host and storage providers are cloud services. For each, we record which security duties are
theirs (physical security, hardware, hypervisor) and which are ours (server patching, firewall,
accounts, data). See the SoA theme 7 and `../subprocessors.md`.

## 7. Software supply chain

npm packages are vendors too. Rules are in `secure-development-and-change.md` §5 (lockfile,
frozen installs, vulnerability scanning planned).
