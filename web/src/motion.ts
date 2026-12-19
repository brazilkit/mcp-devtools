import { useEffect, type DependencyList, type RefObject } from 'react';
import {
  animate,
  createScope,
  createTimeline,
  spring,
  utils,
  type EasingParam,
  type JSAnimation,
  type Scope,
  type StaggerFunction,
  type TargetsParam,
  type Tickable,
} from 'animejs';

/**
 * Motion tokens. Every animated value in the panel comes from here, so the
 * timings match the "Motion · anime.js" board in mcp-devtools.pen.
 */
export const MOTION = {
  shellEnter: { duration: 700, ease: 'outExpo', stagger: 60 },
  metricCount: { duration: 900, ease: 'outExpo' },
  rowEnter: { duration: 420, ease: 'out(3)', stagger: 28, cap: 20 },
  barGrow: { duration: 600, ease: 'outQuart', stagger: 20 },
  selectGlide: spring({ bounce: 0.12, duration: 420 }),
  inspectorEnter: { duration: 520, ease: 'outExpo', stagger: 40 },
  tabSlide: spring({ bounce: 0.2, duration: 380 }),
  rulerSeek: spring({ bounce: 0.15, duration: 520 }),
  statTween: { duration: 400, ease: 'outQuart' },
  pressDown: spring({ bounce: 0, duration: 120 }),
  pressUp: spring({ bounce: 0.3, duration: 320 }),
  livePulse: { duration: 1400, ease: 'inOutSine' },
  wireFlow: { duration: 900, ease: 'linear' },
  menuPop: spring({ bounce: 0.2, duration: 320 }),
  menuItems: { duration: 260, ease: 'out(3)', stagger: 18 },
  menuClose: { duration: 110, ease: 'in(2)' },
} as const;

const REDUCE = '(prefers-reduced-motion: reduce)';

/** How the page's frames are behaving. Probed by the first entrance animation of a session. */
let frames: 'unknown' | 'flowing' | 'stalled' = 'unknown';
/** Entrance animations that have not drawn a frame yet, with the way to settle each one. */
const starting = new Map<Tickable, () => void>();
const resumed = new Set<() => void>();
let probe: number | undefined;

/**
 * Entrance animations begin by hiding their target. In a page that cannot draw
 * frames (a background tab, an occluded preview) nothing would ever show, so
 * the first animation also asks for a frame: when none arrives within a second
 * every animation registered meanwhile is settled at once, and later ones are
 * skipped until a frame comes back.
 */
function watch(): void {
  if (probe !== undefined) {
    return;
  }
  let drawn = false;
  requestAnimationFrame(() => {
    drawn = true;
  });
  probe = window.setTimeout(() => {
    probe = undefined;
    if (drawn) {
      frames = 'flowing';
      starting.clear();
      return;
    }
    frames = 'stalled';
    for (const settle of starting.values()) {
      settle();
    }
    starting.clear();
    // A page that starts drawing again gets its motion back; the next frame proves it.
    for (const event of ['pointerdown', 'keydown', 'focus', 'visibilitychange']) {
      window.addEventListener(event, resume, { once: true });
    }
  }, 1000);
}

function resume(): void {
  requestAnimationFrame(() => {
    if (frames !== 'stalled') {
      return;
    }
    frames = 'unknown';
    for (const listen of resumed) {
      listen();
    }
  });
}

/** True when motion should be skipped: the OS asks for less of it, or the page cannot draw frames. */
export function reducedMotion(): boolean {
  return frames === 'stalled' || window.matchMedia(REDUCE).matches;
}

/** Registers an entrance animation so it is settled instead of left half-done if frames turn out to be unavailable. */
export function reveal<T extends Tickable>(animation: T, settle: () => void = () => animation.revert()): T {
  if (frames === 'stalled') {
    settle();
    return animation;
  }
  if (frames === 'unknown') {
    starting.set(animation, settle);
    watch();
  }
  return animation;
}

type MotionRoot = RefObject<HTMLElement | SVGElement | null> | HTMLElement | SVGElement | null;
export type ScopeSetup = (scope: Scope) => void | (() => void);

/**
 * Runs `setup` inside an anime.js scope rooted at `root`. Whatever it animates
 * is reverted when `deps` change or the component unmounts, so re-rendering
 * never stacks animations on the same elements.
 */
export function useMotion(root: MotionRoot, setup: ScopeSetup, deps: DependencyList): void {
  useEffect(() => {
    const el = root !== null && 'current' in root ? root.current : root;
    if (el === null) {
      return;
    }
    const scope = createScope({ root: el }).add((self) => setup(self as Scope));
    return () => {
      scope.revert();
    };
  }, [root, ...deps]);
}

/** Stops `previous` mid-flight so the next animation can take over its target without a fight. */
export function handOff(previous: Tickable | null): void {
  previous?.pause();
}

/** Elements matching `selector` under the scope's root. */
export function within(scope: Scope, selector: string): HTMLElement[] {
  return Array.from((scope.root as HTMLElement).querySelectorAll<HTMLElement>(selector));
}

/** Tweens the figure in `el` from `from` to `to`, rewriting it as `format(value)` on every frame. */
export function countUp(el: HTMLElement, from: number, to: number, format: (value: number) => string, duration: number, previous: Tickable | null): JSAnimation | null {
  if (reducedMotion()) {
    previous?.pause();
    el.textContent = format(to);
    return null;
  }
  previous?.pause();
  const value = { v: from };
  const finish = (): void => {
    el.textContent = format(to);
  };
  return reveal(
    animate(value, {
      v: to,
      duration,
      ease: MOTION.metricCount.ease,
      modifier: utils.round(0),
      onUpdate: () => {
        el.textContent = format(value.v);
      },
    }),
    finish,
  );
}

/** Brief tint on a figure that just changed; the inline colour is dropped afterwards so themes still apply. */
export function flash(el: HTMLElement, color: string): void {
  if (reducedMotion() || color === '') {
    return;
  }
  const back = getComputedStyle(el).color;
  animate(el, {
    color: [color, back],
    duration: MOTION.statTween.duration,
    ease: MOTION.statTween.ease,
    onComplete: () => el.style.removeProperty('color'),
  });
}

/** Elements that show activity in progress. New ones pick the pulse up through a MutationObserver. */
const PULSING = '.st-pending .fill, .dot.live, .wf-now, .ob-tap';

export function installLoops(scope: Scope): () => void {
  const root = scope.root as HTMLElement;
  const pulsing = new WeakSet<Element>();
  const attach = (): void =>
    scope.execute(() => {
      for (const el of root.querySelectorAll<HTMLElement>(PULSING)) {
        if (pulsing.has(el)) {
          continue;
        }
        pulsing.add(el);
        animate(el, { opacity: [1, 0.35], duration: MOTION.livePulse.duration, ease: MOTION.livePulse.ease, loop: true, alternate: true });
      }
    });
  if (!reducedMotion()) {
    attach();
  }
  const observer = new MutationObserver(() => {
    if (!reducedMotion()) {
      attach();
    }
  });
  resumed.add(attach);
  observer.observe(root, { childList: true, subtree: true });
  return () => {
    observer.disconnect();
    resumed.delete(attach);
  };
}

/** Rows and JSON toggles are clicked constantly, so they keep their size. */
const PRESSABLE = 'button:not(.row):not(.wf-bar):not(.jt-toggle):not(.jt-summary):not(.jt-more):not(.copy), a.btn';

/** Scale feedback for the remaining buttons: a touch smaller while pressed, a spring back on release. */
export function installPress(scope: Scope): () => void {
  const root = scope.root as HTMLElement;
  let pressed: HTMLElement | null = null;
  const closest = (event: Event): HTMLElement | null => (event.target as Element | null)?.closest(PRESSABLE) ?? null;
  const down = (event: PointerEvent): void => {
    const el = closest(event);
    if (event.button !== 0 || el === null || reducedMotion()) {
      return;
    }
    pressed = el;
    scope.execute(() => animate(el, { scale: 0.97, ease: MOTION.pressDown.ease }));
  };
  const up = (): void => {
    const el = pressed;
    pressed = null;
    if (el === null || reducedMotion()) {
      return;
    }
    scope.execute(() => animate(el, { scale: 1, ease: MOTION.pressUp.ease }));
  };
  root.addEventListener('pointerdown', down);
  root.addEventListener('pointerup', up);
  root.addEventListener('pointercancel', up);
  return () => {
    root.removeEventListener('pointerdown', down);
    root.removeEventListener('pointerup', up);
    root.removeEventListener('pointercancel', up);
  };
}

/** The shell assembles on load: top bar, rail and toolbar rise in turn, the foot lines fade up last. */
export function shellEnter(scope: Scope): void {
  if (reducedMotion()) {
    return;
  }
  const { duration, ease, stagger: gap } = MOTION.shellEnter;
  reveal(
    createTimeline({ defaults: { ease, duration } })
      .add('.top', { y: [-12, 0], opacity: [0, 1] }, 0)
      .add('.rail', { x: [-12, 0], opacity: [0, 1] }, gap)
      .add('.toolbar', { y: [-8, 0], opacity: [0, 1] }, gap * 2)
      .add('.list-foot, .rail-foot', { opacity: [0, 1] }, 300),
  );
}

/** Fade-and-rise entrance, the one move shared by rows, rail items and inspector sections. */
export function enter(
  targets: TargetsParam,
  options: { axis?: 'x' | 'y'; distance?: number; delay?: number | StaggerFunction<number>; duration?: number; ease?: EasingParam } = {},
): JSAnimation {
  const { axis = 'y', distance = 8, delay = 0, duration = MOTION.rowEnter.duration, ease = 'out(3)' } = options;
  return reveal(animate(targets, { [axis]: [distance * -1, 0], opacity: [0, 1], delay, duration, ease }));
}
