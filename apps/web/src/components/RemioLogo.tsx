import type { SVGProps } from "react";

export interface RemioLogoProps extends SVGProps<SVGSVGElement> {
  size?: number | string;
}

export function RemioLogo({ size = 24, ...props }: RemioLogoProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 128 128"
      width={size}
      height={size}
      aria-hidden="true"
      {...props}
    >
      <path fill="var(--logo-arc, #3DB6FF)" d="M10 38 27 16Q30 12 36 12H77C121 12 126 67 90 80L117 116H88Q83 116 80 112L42 62H76C94 62 94 38 76 38Z" />
      <path fill="var(--logo-fold, #247BFA)" d="M42 62H76L90 80 74 104Z" />
      <path fill="var(--logo-tip, #59DBFF)" d="M10 38 27 16Q30 12 36 12H65L45 38Z" />
      <path fill="var(--logo-stem, #F1F7FF)" d="M12 116V78Q12 73 15 69L32 47 49 70 18 112Q16 115 12 116Z" />
    </svg>
  );
}
