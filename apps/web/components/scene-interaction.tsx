'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';

/** Public-page decorative interaction. It never reads product or wallet state. */
export function SceneInteraction({
  children,
  variant = 'chain',
}: {
  children: ReactNode;
  variant?: 'chain' | 'reserve' | 'contact';
}) {
  const root = useRef<HTMLDivElement>(null);
  const art = useRef<HTMLDivElement>(null);
  const angle = useRef({ x: 0, y: 0 });
  const motionFrame = useRef(0);
  const [enabled, setEnabled] = useState(false);
  const [visible, setVisible] = useState(false);
  const [foreground, setForeground] = useState(true);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setEnabled(!media.matches && CSS.supports('transform-style', 'preserve-3d'));
    const visibility = () => setForeground(!document.hidden);
    sync();
    visibility();
    media.addEventListener('change', sync);
    document.addEventListener('visibilitychange', visibility);
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), {
            threshold: 0.05,
          });
    if (observer && root.current) observer.observe(root.current);
    else setVisible(true);
    return () => {
      observer?.disconnect();
      media.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  useEffect(() => {
    const node = art.current;
    const frame = root.current;
    if (!node || !frame || !enabled || !visible || !foreground) return;
    const fine = matchMedia('(hover: hover) and (pointer: fine)');
    let start: { id: number; x: number; y: number; pitch: number; yaw: number; captured: boolean } | null =
      null;
    const paint = (x: number, y: number) => {
      cancelAnimationFrame(motionFrame.current);
      motionFrame.current = requestAnimationFrame(() => {
        frame.style.setProperty('--scene-pitch', `${Math.max(-16, Math.min(16, x))}deg`);
        frame.style.setProperty('--scene-yaw', `${Math.max(-36, Math.min(36, y))}deg`);
        motionFrame.current = 0;
      });
    };
    const end = (event?: PointerEvent) => {
      if (event && (!start || event.pointerId !== start.id)) return;
      const active = start;
      start = null;
      setDragging(false);
      if (active && node.hasPointerCapture(active.id)) node.releasePointerCapture(active.id);
      paint(angle.current.x, angle.current.y);
    };
    const down = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0 || start) return;
      start = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        pitch: angle.current.x,
        yaw: angle.current.y,
        captured: false,
      };
    };
    const move = (event: PointerEvent) => {
      if (!event.isPrimary) return;
      if (start && start.id === event.pointerId) {
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;
        if (!start.captured) {
          // Vertical gestures remain native page scrolling on touch screens.
          if (event.pointerType === 'touch' && Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 8) {
            start = null;
            return;
          }
          if (Math.abs(dx) + Math.abs(dy) < 6) return;
          node.setPointerCapture(event.pointerId);
          start.captured = true;
          setDragging(true);
        }
        angle.current = {
          x: Math.max(-10, Math.min(10, start.pitch - dy * 0.12)),
          y: Math.max(-28, Math.min(28, start.yaw + dx * 0.2)),
        };
        paint(angle.current.x, angle.current.y);
      } else if (event.pointerType === 'mouse' && fine.matches) {
        const bounds = node.getBoundingClientRect();
        paint(
          angle.current.x - ((event.clientY - bounds.top) / bounds.height - 0.5) * 10,
          angle.current.y + ((event.clientX - bounds.left) / bounds.width - 0.5) * 16,
        );
      }
    };
    const leave = () => {
      if (start?.captured) return;
      end();
    };
    node.addEventListener('pointerdown', down);
    node.addEventListener('pointermove', move);
    node.addEventListener('pointerup', end);
    node.addEventListener('pointercancel', end);
    node.addEventListener('lostpointercapture', end);
    node.addEventListener('pointerleave', leave);
    return () => {
      node.removeEventListener('pointerdown', down);
      node.removeEventListener('pointermove', move);
      node.removeEventListener('pointerup', end);
      node.removeEventListener('pointercancel', end);
      node.removeEventListener('lostpointercapture', end);
      node.removeEventListener('pointerleave', leave);
      if (start && node.hasPointerCapture(start.id)) node.releasePointerCapture(start.id);
      cancelAnimationFrame(motionFrame.current);
      motionFrame.current = 0;
      setDragging(false);
    };
  }, [enabled, visible, foreground]);

  return (
    <div
      ref={root}
      className={`continuity-scene continuity-scene--${variant}`}
      data-motion={enabled ? 'interactive' : 'static'}
      data-running={enabled && visible && foreground && !dragging}
      data-dragging={dragging}
    >
      <div ref={art} className="continuity-scene__art" aria-hidden="true">
        {children}
      </div>
    </div>
  );
}
