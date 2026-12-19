import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { animate, stagger, type JSAnimation } from 'animejs';
import { useClickOutside } from './hooks.ts';
import { Icon } from './icons.tsx';
import { MOTION, handOff, reducedMotion, reveal, useMotion, within } from './motion.ts';

export type SelectOption = { value: string; label: string; tone?: 'ok' | 'err' | 'info' };

/**
 * A filter in the toolbar. It is not a native select: the open list of one is drawn by the OS and
 * ignores the theme. Arrows and Enter open it from the trigger; inside, arrows, Home and End move,
 * Enter picks, Escape and Tab close.
 */
export function Select({ value, options, onChange, ariaLabel }: {
  value: string;
  options: ReadonlyArray<SelectOption>;
  onChange: (value: string) => void;
  ariaLabel: string;
}) {
  const baseId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const entering = useRef<JSAnimation | null>(null);
  const exiting = useRef<JSAnimation | null>(null);
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const hasTones = options.some((option) => option.tone !== undefined);

  const openMenu = (): void => {
    setActive(selectedIndex);
    setOpen(true);
  };

  const close = (refocus: boolean): void => {
    if (!open || exiting.current !== null) {
      return;
    }
    const finish = (): void => {
      exiting.current = null;
      setOpen(false);
      if (refocus) {
        trigger.current?.focus({ preventScroll: true });
      }
    };
    const el = menu.current;
    if (el === null || reducedMotion()) {
      finish();
      return;
    }
    handOff(entering.current);
    exiting.current = animate(el, {
      opacity: 0,
      y: -3,
      duration: MOTION.menuClose.duration,
      ease: MOTION.menuClose.ease,
      onComplete: finish,
    });
  };

  const choose = (index: number): void => {
    const option = options[index];
    if (option) {
      onChange(option.value);
    }
    close(true);
  };

  const [setRef] = useClickOutside(() => close(false));

  // The menu springs out of the trigger's corner and its options rise in turn.
  useMotion(
    menu,
    (scope) => {
      if (reducedMotion()) {
        return;
      }
      entering.current = reveal(animate(scope.root, { opacity: [0, 1], scale: [0.97, 1], y: [-4, 0], ease: MOTION.menuPop }));
      const { duration, ease, stagger: gap } = MOTION.menuItems;
      reveal(animate(within(scope, '.select-option'), { y: [4, 0], opacity: [0, 1], delay: stagger(gap, { start: 20 }), duration, ease }));
    },
    [open],
  );

  // Keyboard input goes to the list while it is open; Escape closes it before anything behind it.
  useEffect(() => {
    if (!open) {
      return;
    }
    menu.current?.focus({ preventScroll: true });
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopImmediatePropagation();
        event.preventDefault();
        close(true);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const onTriggerKey = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      openMenu();
    }
  };

  const onListKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const last = options.length - 1;
    const move = (to: (index: number) => number): void => {
      event.preventDefault();
      setActive((current) => Math.min(last, Math.max(0, to(current))));
    };
    if (event.key === 'ArrowDown') {
      move((index) => index + 1);
    } else if (event.key === 'ArrowUp') {
      move((index) => index - 1);
    } else if (event.key === 'Home') {
      move(() => 0);
    } else if (event.key === 'End') {
      move(() => last);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      choose(active);
    } else if (event.key === 'Tab') {
      close(false);
    }
  };

  return (
    <div className="select-wrap" ref={setRef}>
      <button
        type="button"
        className="select"
        ref={trigger}
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={open ? `${baseId}-listbox` : undefined}
        aria-haspopup="listbox"
        onClick={() => (open ? close(true) : openMenu())}
        onKeyDown={onTriggerKey}
      >
        {options[selectedIndex]?.label}
        <Icon name="chevron-down" size={13} />
      </button>
      {open && (
        <div
          className="select-menu"
          role="listbox"
          id={`${baseId}-listbox`}
          aria-label={ariaLabel}
          tabIndex={-1}
          ref={menu}
          aria-activedescendant={`${baseId}-${active}`}
          onKeyDown={onListKey}
        >
          {options.map((option, index) => (
            <div
              key={option.value}
              role="option"
              id={`${baseId}-${index}`}
              className={`select-option${index === active ? ' active' : ''}`}
              aria-selected={option.value === value}
              onMouseEnter={() => setActive(index)}
              onClick={() => choose(index)}
            >
              {hasTones && <i className={`dot${option.tone ? ` tone-${option.tone}` : ' empty'}`} aria-hidden />}
              <span className="select-label">{option.label}</span>
              <span className="select-tick" aria-hidden>
                {option.value === value && <Icon name="check" size={13} />}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
