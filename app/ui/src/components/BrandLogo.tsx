/** Shared brand mark for the navigation and browser login screen. */
export function BrandLogo({ className = "" }: { className?: string }) {
  return (
    <picture className={`brand-logo ${className}`.trim()}>
      <source media="(prefers-color-scheme: dark)" srcSet="./brand/myrec-logo-dark.svg" />
      <img src="./brand/myrec-logo.svg" alt="myrec" />
    </picture>
  );
}
