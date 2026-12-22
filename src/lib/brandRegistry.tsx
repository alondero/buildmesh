import minimaxLogo from '../assets/providers/minimax.svg';
import antigravityLogo from '../assets/providers/antigravity.png';
import grokLogo from '../assets/providers/grok.svg';
import freebuffLogo from '../assets/providers/freebuff.svg';

export type InlineIconProps = { className?: string; title?: string };

type BrandIcon =
  | {
      kind: 'inline';
      component: (props: InlineIconProps) => React.JSX.Element;
    }
  | {
      kind: 'image';
      src: string;
    };

export type Brand = {
  readonly id: string;
  readonly icon: BrandIcon;
  readonly chipHex: string;
  readonly chipClass: string;
};

function ClaudeCodeIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path fill="currentColor" d="M21 10.5h3v3h-3v3h-1.5v3H18v-3h-1.5v3H15v-3H9v3H7.5v-3H6v3H4.5v-3H3v-3H0v-3h3v-6h18Zm-15 0h1.5v-3H6Zm10.5 0H18v-3h-1.5z" />
    </svg>
  );
}

function OpenAIIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 306 320" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path fill="currentColor" d="M123.2,118.3V85c0-2.2,0.6-3.8,2.9-5.1L187.9,44c8.3-4.8,18.9-7,29.2-7c39.1,0,63.8,30.1,63.8,62.5c0,2.6,0,6.1-0.6,9l-64.7-37.8c-3.2-1.9-6.7-2.2-10.6,0L123.2,118.3z M266.1,236.6v-74c0-4.2-1.6-7-5.4-9.3l-82-47.7l28.8-16.7c1.6-1,4.2-1,5.8,0l62.2,35.9c17.6,10.3,29.8,32.7,29.8,54.1C305.2,204.2,289.8,227.6,266.1,236.6z M106.2,172.8l-28.5-17c-2.2-1.3-2.9-2.9-2.9-5.1V79.3c0-34.9,26.6-61.2,62.8-61.2c14.1,0,27.6,4.8,38.4,13.5L111.7,69c-3.8,2.2-5.4,5.1-5.4,9.3V172.8z M162,204.9l-38.8-21.8v-46.1l38.8-21.8l38.4,21.8v46.1L162,204.9z M186,301.9c-14.1,0-27.6-4.8-38.4-13.5L212,251c3.8-2.2,5.4-5.1,5.4-9.3v-94.5l28.8,17c2.2,1.3,2.9,2.9,2.9,5.1v71.5C249.1,275.7,222.2,301.9,186,301.9z M110.4,231.1l-62.2-35.9c-17.6-10.3-29.8-32.7-29.8-54.1c0-25.6,15.7-48.7,39.4-57.7v74.3c0,4.2,1.6,7,5.4,9.3l81.7,47.4l-28.8,16.7C114.6,232.1,112,232.1,110.4,231.1z M106.5,283c-36.8,0-63.8-27.6-63.8-61.8c0-3.2,0.3-6.4,0.6-9.3l64.4,37.2c3.8,2.2,7,2.2,10.9,0l81.7-47.4V235c0,2.2-0.6,3.8-2.9,5.1L135.7,276C127.4,280.8,116.8,283,106.5,283z M186,319.2c38.4,0,70.5-27.6,77.5-64.1c35.9-9,59-42.3,59-76.3c0-22.4-9.6-43.9-27.2-59.6c1.6-6.7,2.9-13.8,2.9-20.5c0-45.2-36.8-79.1-79.1-79.1c-8.7,0-17.3,1.6-25.6,4.5C179,9.7,159.4,0.8,137.6,0.8c-38.4,0-70.5,27.6-77.5,64.1c-35.9,9-59,42.3-59,76.3c0,22.4,9.6,43.9,27.2,59.6c-1.6,6.7-2.9,13.8-2.9,20.5c0,45.2,36.8,79.1,79.1,79.1c8.7,0,17.3,1.6,25.6,4.5C144.7,310.3,164.2,319.2,186,319.2z" />
    </svg>
  );
}

function OpenCodeIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 240 300" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path d="M180 240H60V120H180V240Z" fill="currentColor" fillOpacity="0.4" />
      <path d="M180 60H60V240H180V60ZM240 300H0V0H240V300Z" fill="currentColor" />
    </svg>
  );
}

function KimiIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 24 25" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path fill="currentColor" d="M21.72 0.94C22.95 0.94 23.95 1.94 23.95 3.17C23.95 4.4 22.95 5.4 21.72 5.4H19.75C19.6 5.4 19.49 5.28 19.49 5.14V3.17C19.49 1.94 20.49 0.94 21.72 0.94Z" />
      <path fill="currentColor" d="M9.39 13.95L17.82 5.59C17.98 5.43 17.89 5.12 17.68 5.12H13.14C13.14 5.12 13.04 5.14 13 5.18L3.92 14.19C3.78 14.33 3.57 14.21 3.57 13.98V5.39C3.57 5.24 3.47 5.12 3.35 5.12H0.22C0.1 5.12 0 5.24 0 5.39V23.92C0 24.07 0.1 24.19 0.22 24.19H3.35C3.47 24.19 3.57 24.07 3.57 23.92V20.14C3.57 20.06 3.6 19.98 3.65 19.93L6.47 17.14C6.54 17.07 6.63 17.06 6.71 17.11L14.24 22.65C15.47 23.48 16.85 23.99 18.25 24.14C18.37 24.15 18.48 24.03 18.48 23.87V20.31C18.48 20.17 18.4 20.06 18.29 20.05C17.47 19.92 16.66 19.6 15.94 19.11L9.42 14.39C9.28 14.3 9.27 14.07 9.39 13.95Z" />
    </svg>
  );
}

function CursorIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="400 395 168 191" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path
        fill="currentColor"
        d="M563.463 439.971L487.344 396.057C484.899 394.646 481.883 394.646 479.439 396.057L403.323 439.971C401.269 441.156 400 443.349 400 445.723V534.276C400 536.647 401.269 538.843 403.323 540.029L479.443 583.943C481.887 585.353 484.903 585.353 487.347 583.943L563.466 540.029C565.521 538.843 566.79 536.651 566.79 534.276V445.723C566.79 443.352 565.521 441.156 563.466 439.971H563.463ZM558.681 449.273L485.199 576.451C484.703 577.308 483.391 576.958 483.391 575.966V492.691C483.391 491.027 482.501 489.488 481.058 488.652L408.887 447.016C408.03 446.52 408.38 445.209 409.373 445.209H556.337C558.424 445.209 559.728 447.47 558.685 449.276H558.681V449.273Z"
      />
    </svg>
  );
}

function TerminalIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path fill="currentColor" d="M3 5l9 7-9 7V5z" />
      <path fill="currentColor" d="M14 17h7v3h-7z" />
    </svg>
  );
}

function OpenRouterIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path fillRule="evenodd" fill="currentColor" d="M12 2 L21 7 L21 17 L12 22 L3 17 L3 7 Z M12 6 L19 10 L19 14 L12 18 L5 14 L5 10 Z" />
    </svg>
  );
}

function DeepSeekIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path
        fill="currentColor"
        d="M20.25 10.5c-.4-3.5-3.2-6.25-6.75-6.5-4.25-.3-7.85 2.75-8.25 7-.25 2.6 1 5 3 6.4v2.6c0 .55.45 1 1 1h5.5c.55 0 1-.45 1-1v-2.2c2.75-1.45 4.65-4.25 4.5-7.3zM9 13a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm6 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z"
      />
    </svg>
  );
}

// Official Meta infinity-loop mark (Simple Icons, CC0 — `meta.svg`),
// rendered monochrome via currentColor like the other inline brands.
function MetaIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path
        fill="currentColor"
        d="M6.915 4.03c-1.968 0-3.683 1.28-4.871 3.113C.704 9.208 0 11.883 0 14.449c0 .706.07 1.369.21 1.973a6.624 6.624 0 0 0 .265.86 5.297 5.297 0 0 0 .371.761c.696 1.159 1.818 1.927 3.593 1.927 1.497 0 2.633-.671 3.965-2.444.76-1.012 1.144-1.626 2.663-4.32l.756-1.339.186-.325c.061.1.121.196.183.3l2.152 3.595c.724 1.21 1.665 2.556 2.47 3.314 1.046.987 1.992 1.22 3.06 1.22 1.075 0 1.876-.355 2.455-.843a3.743 3.743 0 0 0 .81-.973c.542-.939.861-2.127.861-3.745 0-2.72-.681-5.357-2.084-7.45-1.282-1.912-2.957-2.93-4.716-2.93-1.047 0-2.088.467-3.053 1.308-.652.57-1.257 1.29-1.82 2.05-.69-.875-1.335-1.547-1.958-2.056-1.182-.966-2.315-1.303-3.454-1.303zm10.16 2.053c1.147 0 2.188.758 2.992 1.999 1.132 1.748 1.647 4.195 1.647 6.4 0 1.548-.368 2.9-1.839 2.9-.58 0-1.027-.23-1.664-1.004-.496-.601-1.343-1.878-2.832-4.358l-.617-1.028a44.908 44.908 0 0 0-1.255-1.98c.07-.109.141-.224.211-.327 1.12-1.667 2.118-2.602 3.358-2.602zm-10.201.553c1.265 0 2.058.791 2.675 1.446.307.327.737.871 1.234 1.579l-1.02 1.566c-.757 1.163-1.882 3.017-2.837 4.338-1.191 1.649-1.81 1.817-2.486 1.817-.524 0-1.038-.237-1.383-.794-.263-.426-.464-1.13-.464-2.046 0-2.221.63-4.535 1.66-6.088.454-.687.964-1.226 1.533-1.533a2.264 2.264 0 0 1 1.088-.285z"
      />
    </svg>
  );
}

function CommandCodeIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  );
}

// Official Cline mark (Simple Icons, CC0), rendered monochrome via
// currentColor like the other inline brands. The chip carries Cline's
// mascot green (#3DDC84).
function PerchIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path
        fill="currentColor"
        d="M7 3h7.2a5.2 5.2 0 0 1 0 10.4H10v7.6H7V3zm3 2.6v5.2h4.1a2.6 2.6 0 0 0 0-5.2H10z"
      />
    </svg>
  );
}

function DevinIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 425 425" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path
        fill="currentColor"
        d="M70 159.333V91.3471C70 88.3592 71.594 85.5983 74.1816 84.1044L133.043 50.1205C135.631 48.6265 138.819 48.6265 141.407 50.1205L200.269 84.1044C202.856 85.5983 204.45 88.3592 204.45 91.3471V126.068C204.708 137.606 210.806 148.734 221.531 154.926C232.256 161.117 244.942 160.834 255.063 155.289L285.132 137.929C287.719 136.435 290.907 136.435 293.495 137.929L352.357 171.913C354.944 173.406 356.538 176.167 356.538 179.155V247.123C356.538 250.111 354.944 252.872 352.357 254.366L293.495 288.35C290.907 289.844 287.719 289.844 285.132 288.35L255.306 271.13C245.146 265.456 232.344 265.117 221.534 271.358C210.809 277.55 204.711 288.678 204.453 300.215V334.926C204.453 337.914 202.859 340.675 200.271 342.169L141.41 376.153C138.822 377.647 135.634 377.647 133.046 376.153L74.1845 342.169C71.5969 340.675 70.0028 337.914 70.0028 334.926V266.959C70.0029 263.971 71.5969 261.21 74.1845 259.716L133.046 225.732C135.634 224.238 138.822 224.238 141.41 225.732L171.547 243.132C181.656 248.638 194.306 248.906 205.005 242.729C215.815 236.488 221.922 225.231 222.088 213.595C221.83 202.057 215.732 189.737 205.008 183.545C194.283 177.353 181.597 177.636 171.476 183.181L141.269 200.72C138.67 202.229 135.461 202.228 132.864 200.716L74.1576 166.562C71.5835 165.065 70 162.311 70 159.333Z"
      />
    </svg>
  );
}

function ClineIcon({ className, title }: InlineIconProps) {
  return (
    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <title>{title}</title>
      <path
        fill="currentColor"
        d="m23.365 13.556-1.442-2.895V8.994c0-2.764-2.218-5.002-4.954-5.002h-2.464c.178-.367.276-.779.276-1.213A2.77 2.77 0 0 0 12.018 0a2.77 2.77 0 0 0-2.763 2.779c0 .434.098.846.276 1.213H7.067c-2.736 0-4.954 2.238-4.954 5.002v1.667L.64 13.549c-.149.29-.149.636 0 .927l1.472 2.855v1.667C2.113 21.762 4.33 24 7.067 24h9.902c2.736 0 4.954-2.238 4.954-5.002V17.33l1.44-2.865c.143-.286.143-.622.002-.91m-12.854 2.36a2.27 2.27 0 0 1-2.261 2.273 2.27 2.27 0 0 1-2.261-2.273v-4.042A2.27 2.27 0 0 1 8.249 9.6a2.267 2.267 0 0 1 2.262 2.274zm7.285 0a2.27 2.27 0 0 1-2.26 2.273 2.27 2.27 0 0 1-2.262-2.273v-4.042A2.267 2.267 0 0 1 15.535 9.6a2.267 2.267 0 0 1 2.261 2.274z"
      />
    </svg>
  );
}

type BrandRegistration = Brand & { readonly aliases?: readonly string[] };

// Colour-baked assets stay as images; monochrome marks remain inline so
// currentColor can follow the surface where ProviderIcon is rendered.
export const BRANDS: readonly BrandRegistration[] = [
  { id: 'anthropic', aliases: ['claude'], icon: { kind: 'inline', component: ClaudeCodeIcon }, chipHex: '#1d7cfc', chipClass: 'bg-blue-500' },
  { id: 'minimax', aliases: ['mcode'], icon: { kind: 'image', src: minimaxLogo }, chipHex: '#6366f1', chipClass: 'bg-indigo-500' },
  { id: 'kimi', icon: { kind: 'inline', component: KimiIcon }, chipHex: '#00c4c4', chipClass: 'bg-cyan-500' },
  // Cursor's current 2D mark is the warm-black/light cube treatment shown
  // in the official brand assets: https://cursor.com/en-US/brand
  { id: 'cursor', icon: { kind: 'inline', component: CursorIcon }, chipHex: '#1B1913', chipClass: 'bg-neutral-900' },
  { id: 'agy', icon: { kind: 'image', src: antigravityLogo }, chipHex: '#10b981', chipClass: 'bg-emerald-500' },
  { id: 'opencode', icon: { kind: 'inline', component: OpenCodeIcon }, chipHex: '#f59e0b', chipClass: 'bg-amber-500' },
  { id: 'opencode2', icon: { kind: 'inline', component: OpenCodeIcon }, chipHex: '#f59e0b', chipClass: 'bg-amber-500' },
  // DeepSeek brand identity (issue #1127). The harness (`dsh`) and the
  // First-class Model Provider (`deepseek`) share one brand record; the
  // primary id is `deepseek` so `brandFor('deepseek')` resolves to its own
  // entry rather than aliasing. `dsh` and `deepseek-harness` stay
  // resolvable as aliases for the harness-side lookups (`brandFor('dsh')`)
  // so the DeepSeek Harness adapter's brand chip keeps working.
  { id: 'deepseek', aliases: ['dsh', 'deepseek-harness'], icon: { kind: 'inline', component: DeepSeekIcon }, chipHex: '#1E88E5', chipClass: 'bg-blue-600' },
  { id: 'commandcode', aliases: ['cmdc', 'command-code'], icon: { kind: 'inline', component: CommandCodeIcon }, chipHex: '#8C4EDD', chipClass: 'bg-purple-600' },
  { id: 'terminal', icon: { kind: 'inline', component: TerminalIcon }, chipHex: '#9ca3af', chipClass: 'bg-gray-500' },
  { id: 'codex', icon: { kind: 'inline', component: OpenAIIcon }, chipHex: '#10a37f', chipClass: 'bg-gray-500' },
  { id: 'openrouter', icon: { kind: 'inline', component: OpenRouterIcon }, chipHex: '#615EFF', chipClass: 'bg-gray-500' },
  { id: 'grok', icon: { kind: 'image', src: grokLogo }, chipHex: '#0A0A0A', chipClass: 'bg-gray-500' },
  { id: 'freebuff', icon: { kind: 'image', src: freebuffLogo }, chipHex: '#f97316', chipClass: 'bg-orange-500' },
  { id: 'muse-code', aliases: ['muse'], icon: { kind: 'inline', component: MetaIcon }, chipHex: '#0866FF', chipClass: 'bg-blue-600' },
  { id: 'cline', icon: { kind: 'inline', component: ClineIcon }, chipHex: '#3DDC84', chipClass: 'bg-emerald-400' },
  { id: 'perch', icon: { kind: 'inline', component: PerchIcon }, chipHex: '#c2410c', chipClass: 'bg-orange-600' },
  { id: 'devin', icon: { kind: 'inline', component: DevinIcon }, chipHex: '#2563eb', chipClass: 'bg-blue-600' },
];

export const BRAND_REGISTRY = new Map<string, Brand>();

for (const { aliases = [], ...brand } of BRANDS) {
  BRAND_REGISTRY.set(brand.id, brand);
  for (const alias of aliases) BRAND_REGISTRY.set(alias, brand);
  if (brand.id === 'anthropic') BRAND_REGISTRY.set('claude-cloud', brand);
}

/** Resolve a native harness or Proxied Spawn Option id to brand identity. */
export function brandFor(id: string, canonicalBrandId?: string | null): Brand | undefined {
  const explicit = canonicalBrandId ? BRAND_REGISTRY.get(canonicalBrandId) : undefined;
  if (explicit) return explicit;
  const separator = id.indexOf(':');
  const brandId = separator === -1 ? id : id.slice(separator + 1);
  const direct = BRAND_REGISTRY.get(brandId);
  if (direct) return direct;
  const wslSuffix = brandId.match(/^(.+)-wsl(?:-[0-9a-f]+)?$/);
  if (wslSuffix) {
    return BRAND_REGISTRY.get(wslSuffix[1]);
  }
  const windowsSuffix = brandId.match(/^(.+)-windows$/);
  if (windowsSuffix) {
    return BRAND_REGISTRY.get(windowsSuffix[1]);
  }
  return undefined;
}
