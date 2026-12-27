/** WhatsApp-style colours used across the app. */
export const colors = {
  brand: '#008069',
  brandDark: '#005c4b',
  accent: '#25d366',
  wallpaper: '#efeae2',
  outBubble: '#d9fdd3',
  inBubble: '#ffffff',
  note: '#fff5c4',
  noteBorder: '#f0dc82',
  eventPill: '#ffffffd9',
  bg: '#ffffff',
  surface: '#f0f2f5',
  text: '#111b21',
  muted: '#667781',
  border: '#e9edef',
  tickBlue: '#53bdeb',
  danger: '#d93025',
  warnBg: '#fff4e5',
  warnText: '#8a4b00',
  white: '#ffffff',
} as const;

export const radius = { sm: 8, md: 12, lg: 20, pill: 999 } as const;

/** Minimum touch target (dp). */
export const TOUCH = 48;
