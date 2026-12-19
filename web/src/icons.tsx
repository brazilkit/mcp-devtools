import type { SVGProps } from 'react';

/**
 * One stroke-drawn icon set on a 16px grid, so every symbol in the panel
 * shares the same weight and rounding.
 */
export type IconName =
  | 'search'
  | 'chevron-down'
  | 'chevron-right'
  | 'pause'
  | 'play'
  | 'download'
  | 'trash'
  | 'x'
  | 'list'
  | 'activity'
  | 'monitor'
  | 'server'
  | 'arrow-right'
  | 'arrow-left'
  | 'swap'
  | 'rotate-ccw'
  | 'copy'
  | 'check'
  | 'file-down'
  | 'terminal'
  | 'repeat'
  | 'box';

const PATHS: Record<IconName, string> = {
  search: 'M7 11.5a4.5 4.5 0 1 0 0-9a4.5 4.5 0 0 0 0 9zM11 11l3.2 3.2',
  'chevron-down': 'M4 6l4 4l4-4',
  'chevron-right': 'M6 4l4 4l-4 4',
  pause: 'M5.5 3.5v9M10.5 3.5v9',
  play: 'M5.5 3.2v9.6l7.6-4.8z',
  download: 'M8 2.5v7.5M4.8 7l3.2 3.2L11.2 7M3 13h10',
  trash: 'M2.8 4.3h10.4M6.2 4.3V2.8h3.6v1.5M4.3 4.3l.5 8.4h6.4l.5-8.4M6.6 6.6v4M9.4 6.6v4',
  x: 'M4 4l8 8M12 4l-8 8',
  list: 'M6 4h7.5M6 8h7.5M6 12h7.5M3 4h.01M3 8h.01M3 12h.01',
  activity: 'M1.5 8h2.5l2-5l2 10l2-5h4.5',
  monitor: 'M2.5 3h11v7.5h-11zM6.5 13.5h3M8 10.5v3',
  server: 'M2.5 3.5h11v4h-11zM2.5 8.5h11v4h-11zM4.5 5.5h.01M4.5 10.5h.01',
  'arrow-right': 'M2.5 8h11M9.5 4l4 4l-4 4',
  'arrow-left': 'M13.5 8h-11M6.5 4l-4 4l4 4',
  swap: 'M3 5.5h9.5M10 2.5l3 3l-3 3M13 10.5H3.5M6 7.5l-3 3l3 3',
  'rotate-ccw': 'M2.8 8a5.2 5.2 0 1 0 1.6-3.7M2.8 2.6v3.2h3.2',
  copy: 'M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3',
  check: 'M3 8.5l3 3l7-7',
  'file-down': 'M9 2.2H4v11.6h8V5.2zM9 2.2v3h3M8 7v4M6.2 9.4L8 11.2l1.8-1.8',
  terminal: 'M3 4.8l3 3.2l-3 3.2M8.2 11.2h4.8',
  repeat: 'M4.5 3.2h7a2.5 2.5 0 0 1 2.5 2.5v1.1M11.5 12.8h-7A2.5 2.5 0 0 1 2 10.3V9.2M6 1.2l-1.5 2L6 5.2M10 10.8l1.5 2l-1.5 2',
  box: 'M8 2.2l5.5 3v5.6l-5.5 3l-5.5-3V5.2zM2.5 5.2L8 8.2l5.5-3M8 8.2v5.6',
};

export function Icon({ name, size = 15, className, ...rest }: { name: IconName; size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      className={className ? `icon ${className}` : 'icon'}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The brand mark: a ring around a core, the tap that sits on the wire between client and server. */
export function LogoMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg className={className ? `logo-mark ${className}` : 'logo-mark'} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="10" stroke="var(--accent)" strokeWidth={2} opacity={0.55} />
      <circle cx="12" cy="12" r="6" fill="var(--accent)" />
    </svg>
  );
}
