"use client";

import { useId, type CSSProperties } from "react";
import type { AgentRole } from "@/lib/agent/agentRoles";
import { cn } from "@/lib/utils";
import styles from "./agent-role-avatar.module.css";

export type AgentAvatarMotion =
  | "static"
  | "idle"
  | "working"
  | "responding"
  | "error";

interface RoleAvatarSpec {
  /** Solid organic-geometric silhouette path on a 24x24 viewBox. */
  bodyPath: string;
  /** Subtle top-left to bottom-right matte gradient stops. */
  gradient: readonly [string, string];
  /** Vertical capsule eyes: [leftX, rightX, y, height]. */
  eyes: readonly [number, number, number, number];
  /** Staggered blink phase so companion trios do not blink in lockstep. */
  blinkDelay: string;
}

const EYE_WIDTH = 2.55;
const EYE_RADIUS = EYE_WIDTH / 2;
const EYE_FILL = "#14161A";

/**
 * Grok-Bot-inspired minimal geometric companion avatars (AUC-AVATARS).
 * Solid plump silhouettes paired with crisp dark capsule eyes — no busy thin
 * strokes, mouths, or outer ring cages — distinguishable at 18–30px by
 * silhouette alone as well as color:
 * - insight (职业顾问): plump superellipse squircle (calm, analytical)
 * - pilot   (执行助手): rounded gumdrop triangle (agile, forward-moving)
 * - reflect (复盘教练): soft 5-lobe blossom/star (warm, supportive)
 */
const ROLE_SPECS: Record<AgentRole, RoleAvatarSpec> = {
  insight: {
    bodyPath:
      "M 12 2.2 C 19.6 2.2 21.8 4.4 21.8 12 C 21.8 19.6 19.6 21.8 12 21.8 C 4.4 21.8 2.2 19.6 2.2 12 C 2.2 4.4 4.4 2.2 12 2.2 Z",
    gradient: ["#B49AFF", "#8C68FB"],
    eyes: [7.75, 13.7, 9.1, 5.4],
    blinkDelay: "0.6s",
  },
  pilot: {
    bodyPath:
      "M 12 2.0 C 15.4 2.0 21.8 12.2 21.8 17.2 C 21.8 20.6 18.8 21.8 12 21.8 C 5.2 21.8 2.2 20.6 2.2 17.2 C 2.2 12.2 8.6 2.0 12 2.0 Z",
    gradient: ["#5EC4FF", "#2893F6"],
    eyes: [7.9, 13.55, 11.0, 5.0],
    blinkDelay: "2.3s",
  },
  reflect: {
    bodyPath:
      "M 12 1.75 C 14.62 1.75 15.5 4.9 16.7 5.78 C 17.91 6.65 21.18 6.52 21.99 9.01 C 22.79 11.49 20.07 13.31 19.61 14.72 C 19.15 16.14 20.29 19.21 18.17 20.74 C 16.05 22.28 13.49 20.25 12 20.25 C 10.51 20.25 7.95 22.28 5.83 20.74 C 3.71 19.21 4.85 16.14 4.39 14.72 C 3.93 13.31 1.21 11.49 2.01 9.01 C 2.82 6.52 6.09 6.65 7.3 5.78 C 8.5 4.9 9.38 1.75 12 1.75 Z",
    gradient: ["#5CE3AE", "#22BF86"],
    eyes: [7.8, 13.65, 9.6, 5.0],
    blinkDelay: "4.1s",
  },
};

const MOTION_CLASS: Record<AgentAvatarMotion, string | undefined> = {
  static: undefined,
  idle: styles.idle,
  working: styles.working,
  responding: styles.responding,
  error: styles.error,
};

export function AgentRoleAvatar({
  role,
  size = 24,
  className,
  label,
  motion = "static",
}: {
  role: AgentRole | null | undefined;
  size?: number;
  className?: string;
  label?: string;
  motion?: AgentAvatarMotion;
}) {
  const effective: AgentRole = role ?? "pilot";
  const spec = ROLE_SPECS[effective];
  const rawId = useId();
  const gradientId = `agent-avatar-grad-${effective}-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [leftEyeX, rightEyeX, eyeY, eyeH] = spec.eyes;

  return (
    <span
      className={cn(styles.avatar, MOTION_CLASS[motion], className)}
      style={
        {
          width: size,
          height: size,
          "--avatar-blink-delay": spec.blinkDelay,
        } as CSSProperties
      }
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-testid={`agent-avatar-${effective}`}
      data-avatar-motion={motion}
    >
      <svg
        className={styles.svg}
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        <defs>
          <linearGradient
            id={gradientId}
            x1="18%"
            y1="8%"
            x2="82%"
            y2="94%"
          >
            <stop offset="0%" stopColor={spec.gradient[0]} />
            <stop offset="100%" stopColor={spec.gradient[1]} />
          </linearGradient>
        </defs>
        <path d={spec.bodyPath} fill={`url(#${gradientId})`} />
        <g className={styles.eyeTrack}>
          <g className={styles.eyeBlink}>
            <rect
              x={leftEyeX}
              y={eyeY}
              width={EYE_WIDTH}
              height={eyeH}
              rx={EYE_RADIUS}
              fill={EYE_FILL}
            />
            <rect
              x={rightEyeX}
              y={eyeY}
              width={EYE_WIDTH}
              height={eyeH}
              rx={EYE_RADIUS}
              fill={EYE_FILL}
            />
          </g>
        </g>
      </svg>
    </span>
  );
}
