"use client";

import { useId, type CSSProperties } from "react";
import type { AgentRole } from "@/lib/agent/agentRoles";
import {
  COMPANION_COLORS,
  COMPANION_SHAPES,
  type CompanionColorId,
  type CompanionShapeId,
} from "@/lib/appearance/companions";
import { useCompanionAppearance } from "@/context/CompanionAppearanceContext";
import { cn } from "@/lib/utils";
import styles from "./agent-role-avatar.module.css";

export type AgentAvatarMotion =
  | "static"
  | "idle"
  | "working"
  | "responding"
  | "error";

const EYE_WIDTH = 3.0;
const EYE_RADIUS = EYE_WIDTH / 2;
const EYE_FILL = "#141722";
const CATCHLIGHT_RADIUS = 0.82;
const CATCHLIGHT_OFFSET_X = 1.05;
const CATCHLIGHT_OFFSET_Y = 1.45;

const ROLE_BLINK_DELAY: Record<AgentRole, string> = {
  insight: "0.6s",
  pilot: "2.3s",
  reflect: "4.1s",
};

const MOTION_CLASS: Record<AgentAvatarMotion, string | undefined> = {
  static: styles.static,
  idle: styles.idle,
  working: styles.working,
  responding: styles.responding,
  error: styles.error,
};

/**
 * Original Vocatrya ceramic companion avatars (AUC-AVATARS).
 * Dual-hue ceramic silhouette with soft radial upper-left sheen and glossy
 * catchlight eyes — customizable across 10 curated palettes and 8 original
 * shapes in Settings → Appearance, synchronized with the homepage journey boards.
 */
export function AgentRoleAvatar({
  role,
  size = 24,
  className,
  label,
  motion = "static",
  colorOverride,
  shapeOverride,
}: {
  role: AgentRole | null | undefined;
  size?: number;
  className?: string;
  label?: string;
  motion?: AgentAvatarMotion;
  colorOverride?: CompanionColorId;
  shapeOverride?: CompanionShapeId;
}) {
  const effective: AgentRole = role ?? "pilot";
  const appearanceRole = role ?? "voca";
  const avatarKey = role ?? "voca";
  const { getRoleStyle } = useCompanionAppearance();
  const configured = getRoleStyle(appearanceRole);
  const colorId = colorOverride ?? configured.color;
  const shapeId = shapeOverride ?? configured.shape;

  const colorSpec = COMPANION_COLORS[colorId];
  const shapeSpec = COMPANION_SHAPES[shapeId];

  const rawId = useId();
  const uid = `agent-avatar-${avatarKey}-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const bodyGradId = `${uid}-body`;
  const sheenGradId = `${uid}-sheen`;

  const halfSpan = shapeSpec.eyeSpan / 2;
  const leftEyeX = Number((12 - halfSpan - EYE_WIDTH / 2).toFixed(2));
  const rightEyeX = Number((12 + halfSpan - EYE_WIDTH / 2).toFixed(2));
  const eyeY = shapeSpec.eyeY;
  const eyeH = shapeSpec.eyeH;

  return (
    <span
      className={cn(styles.avatar, MOTION_CLASS[motion], className)}
      style={
        {
          width: size,
          height: size,
          "--avatar-blink-delay": ROLE_BLINK_DELAY[effective],
        } as CSSProperties
      }
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-testid={`agent-avatar-${avatarKey}`}
      data-avatar-motion={motion}
      data-avatar-color={colorId}
      data-avatar-shape={shapeId}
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
            id={bodyGradId}
            x1="15%"
            y1="6%"
            x2="85%"
            y2="94%"
          >
            <stop offset="0%" stopColor={colorSpec.avatarGradient[0]} />
            <stop offset="100%" stopColor={colorSpec.avatarGradient[1]} />
          </linearGradient>
          <radialGradient id={sheenGradId} cx="32%" cy="22%" r="60%">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.34" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
          </radialGradient>
        </defs>
        <path d={shapeSpec.bodyPath} fill={`url(#${bodyGradId})`} />
        <path d={shapeSpec.bodyPath} fill={`url(#${sheenGradId})`} />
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
            <circle
              cx={Number((leftEyeX + CATCHLIGHT_OFFSET_X).toFixed(2))}
              cy={Number((eyeY + CATCHLIGHT_OFFSET_Y).toFixed(2))}
              r={CATCHLIGHT_RADIUS}
              fill="#FFFFFF"
            />
            <circle
              cx={Number((rightEyeX + CATCHLIGHT_OFFSET_X).toFixed(2))}
              cy={Number((eyeY + CATCHLIGHT_OFFSET_Y).toFixed(2))}
              r={CATCHLIGHT_RADIUS}
              fill="#FFFFFF"
            />
          </g>
        </g>
      </svg>
    </span>
  );
}
