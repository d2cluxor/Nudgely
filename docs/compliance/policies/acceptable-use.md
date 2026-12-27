# Acceptable use policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name>                                     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 5.10, 5.14, 6.7, 7.7, 8.1, 8.23. SOC 2 CC1.1, CC2.2, CC6.7.

Every person who works on Nudgely signs this policy when they join and again every year.

## 1. You must

1. Use only your own accounts. Never share a password, a two-step code or an SSH key.
2. Turn on two-step sign-in on every work account that offers it.
3. Keep work passwords in the company password manager (`<password manager — name>`). Use a
   different, long password for each service.
4. Lock your screen when you step away (auto-lock after 5 minutes at most).
5. Keep your laptop and phone up to date: operating system and browser updates within 14 days.
6. Use full-disk encryption on any laptop used for work (FileVault, BitLocker or LUKS).
7. Report at once to the security lead anything odd: a phishing email, a lost device, a
   message sent to the wrong brand, a strange login alert, a secret pasted somewhere public.
8. Open brand data only to do your job for that brand, and give a written reason when the console
   asks for one.
9. Keep brand data inside Nudgely systems. If you must export it (for example to help a brand),
   delete the file when the task is done, and never later than 7 days.

## 2. You must not

1. Copy shopper personal data (phones, emails, addresses, chats) to personal email, personal
   cloud drives, chat apps, spreadsheets on your own device, or AI tools that are not approved.
2. Paste secrets (tokens, keys, `.env.local` contents, database passwords) into chat, tickets,
   code, AI tools or screenshots.
3. Use production data for testing or demos. Use the sandbox WhatsApp channel and the test store.
4. Send messages to a brand's customers yourself, or change a brand's campaigns, unless the brand
   asked you to in writing.
5. Install cracked or untrusted software on a work device.
6. Turn off security tools, logging, or checks in CI without an approved exception.
7. Try to get around row-level security, role checks or the console's reason prompt.
8. Use Nudgely to send spam, or help anyone else do so.

## 3. AI tools

- Approved for code assistance: `<list approved AI coding tools>`.
- Never paste brand data, shopper data or secrets into any AI tool except the product's own AI
  features, which send only what the code allows (see `../subprocessors.md`, Anthropic).

## 4. Email and messaging

- Check the sender before clicking links or opening attachments. Meta, Shopify and Razorpay are
  common phishing disguises.
- Never approve a payment, a key change or an access request that arrives only by chat or email
  without checking with the person by another channel.

## 5. Personal use

Light personal use of work devices is fine if it does not break this policy. The company may
inspect work accounts and devices to investigate a security incident, as allowed by law.

## 6. Breaking this policy

Breaking this policy may lead to loss of access and disciplinary action, up to ending the
contract (`hr-security.md` §6).

## Acknowledgement

I have read and will follow this policy.

Name: \_\_\_\_\_\_\_\_\_\_\_\_ Signature: \_\_\_\_\_\_\_\_\_\_\_\_ Date: \_\_\_\_\_\_\_\_\_\_\_\_
