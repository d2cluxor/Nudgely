# Nudgely phone app (`@nudgely/mobile`)

The team inbox on the phone, for iOS and Android. Built with Expo (React Native, expo-router).
Brand team members link their phone to their Nudgely account, then reply to chats, pick up
unassigned ones, add notes and get notifications for new messages.

## Run it in Expo Go

```sh
pnpm install                              # from the repo root
pnpm --filter @nudgely/mobile start       # scan the QR code in the terminal with Expo Go
```

To prefill the server address while developing, set `EXPO_PUBLIC_SERVER_URL`, for example
`EXPO_PUBLIC_SERVER_URL=http://192.168.1.5:3000 pnpm --filter @nudgely/mobile start`. Plain
`http://` works only for local addresses (localhost, 10.x, 192.168.x, 172.16-31.x); anything else
must be `https://`.

A browser build is also available for quick checks and screenshots (no camera, no
notifications): `pnpm --filter @nudgely/mobile web`, or `pnpm --filter @nudgely/mobile build:web`
to export it to `dist/`.

## Link a phone

1. On a computer, sign in to Nudgely and open **Settings → Phone app**.
2. In the app, scan the QR code shown there. Or tap **Type the code instead** and enter the
   server address and the 8-character code (`XXXX-XXXX`). Codes work once and last 5 minutes.
3. Pick a brand if you belong to more than one.

A linked phone stays signed in while it is used at least once every 30 days, for up to 90 days.
Remove phones any time from the same web page. The token is kept in the phone's secure storage
(Keychain / Keystore). QR codes are `nudgely://pair?server=…&code=…` links, so they also open
the app straight from the phone's own camera.

## Build store apps (EAS)

```sh
npm install -g eas-cli
cd apps/mobile
eas login
eas init                                  # creates the EAS project and writes extra.eas.projectId
eas build --platform android              # or: --platform ios
eas build --profile preview --platform android   # installable APK for testers
eas submit --platform android             # or ios, to upload to the stores
```

Profiles are in `eas.json` (`development`, `preview`, `production`). Bundle ids are
`in.nudgely.app` on both platforms.

## Notifications

- Push uses the Expo push service. Getting a push token needs an EAS project id in
  `app.json` → `expo.extra.eas.projectId` (`eas init` adds it). Push tokens do not work in the
  iOS simulator or Android emulator, and Expo Go on Android no longer supports remote
  notifications: use a `preview` or `development` build to test them.
- Turn notifications on per brand in the app's **Settings**. The app also asks once, right after
  linking. Tapping a notification opens that chat (switching brand if needed).
- Android channels: `messages` and `calls`.
- On the server, `EXPO_ACCESS_TOKEN` is optional; set it only if "enhanced push security" is
  turned on for the EAS project.

## Scripts

| Script      | What it does                             |
| ----------- | ---------------------------------------- |
| `start`     | Expo dev server (Expo Go / dev build)    |
| `web`       | Run in a browser                         |
| `build:web` | Export the web build to `dist/`          |
| `typecheck` | `tsc --noEmit`                           |
| `test`      | Unit tests for the pure helpers (vitest) |

## Layout

- `src/app/` screens (expo-router): `pair`, `brands`, `(tabs)/home|inbox|settings`,
  `chat/[contactId]`.
- `src/api.ts` phone API client (`/api/mobile/*`, types from `@nudgely/core/mobile`).
- `src/pair.ts`, `src/format.ts`, `src/errors.ts`, `src/notify-route.ts`, `src/chat-rows.ts`
  pure helpers with tests. `pair.ts` copies the pairing helpers from `@nudgely/core/mobile`
  (a test keeps them in step), so the app bundle never imports workspace code.
- `src/push.ts` native notifications; `src/push.web.ts` is the no-op web version.
