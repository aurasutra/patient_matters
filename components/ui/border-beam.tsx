'use client';

import type { ReactNode } from 'react';

export type BorderBeamSize = 'sm' | 'md' | 'lg';
export type BorderBeamTheme = 'light' | 'dark';
export type BorderBeamColorVariant = 'forest' | 'emerald' | 'blue' | 'default';

export interface BorderBeamProps {
  children?: ReactNode;
  size?: BorderBeamSize;
  theme?: BorderBeamTheme;
  colorVariant?: BorderBeamColorVariant;
  borderRadius?: number;
  className?: string;
}

const ringMap: Record<BorderBeamColorVariant, string> = {
  forest: 'from-emerald-500/40 via-green-400/20 to-teal-500/40',
  emerald: 'from-emerald-500/40 via-emerald-300/20 to-green-500/40',
  blue: 'from-blue-500/40 via-sky-300/20 to-indigo-500/40',
  default: 'from-emerald-500/35 via-gray-200/40 to-emerald-500/35',
};

export function BorderBeam({
  children,
  colorVariant = 'default',
  theme = 'light',
  borderRadius = 16,
  className = '',
}: BorderBeamProps) {
  const gradient = ringMap[colorVariant] || ringMap.default;
  const innerBg = theme === 'dark' ? 'bg-gray-950' : 'bg-white';

  return (
    <div
      className={`relative p-[1.5px] bg-gradient-to-r ${gradient} shadow-sm ${className}`}
      style={{ borderRadius }}
    >
      <div
        className={`relative ${innerBg} w-full h-full`}
        style={{ borderRadius: Math.max(0, borderRadius - 2) }}
      >
        {children}
      </div>
    </div>
  );
}

export default BorderBeam;
