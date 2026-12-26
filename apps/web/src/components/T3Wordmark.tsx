import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      {...props}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.45}
      strokeLinecap="round"
      strokeLinejoin="round"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M5 9Q4 9 4 7a2.5 2.5 0 0 1 4-2 3 3 0 0 1 5 0 2.5 2.5 0 0 1 4 2q0 2-1 2H5v10a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2v-2h1a2.5 2.5 0 0 0 0-5h-1V9M9 13v2m3-2v2" />
    </svg>
  );
}
