export function Sparkle({ size = 16 }: { size?: number }) {
  return (
    <svg className="sparkle" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1C8.6 5.4 10.6 7.4 15 8C10.6 8.6 8.6 10.6 8 15C7.4 10.6 5.4 8.6 1 8C5.4 7.4 7.4 5.4 8 1Z" />
    </svg>
  );
}
