import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { enterMesh, focusNode } from '../../lib/navigation';
import { useUIStore } from '../../stores/uiStore';
import { useCompanionStore } from '../../stores/companionStore';
import { SafeLink } from '../shared/SafeLink';

export const BUILDMESH_LINK = /^buildmesh:\/\/(grid|node\/\d+)$/;

export function followBuildmeshLink(href: string, meshId?: number): boolean {
  if (href === 'buildmesh://grid') {
    if (meshId !== undefined) enterMesh(meshId, { view: 'mesh' });
    else useUIStore.getState().setViewMode('mesh');
  }
  else if (!focusNode(Number(href.slice('buildmesh://node/'.length)), { view: 'single', scope: 'node' })) {
    useCompanionStore.setState({ error: 'This node is no longer available.' });
    return false;
  }
  if (meshId === undefined) useUIStore.getState().closeOmnibar();
  return true;
}

export default function CompanionResponse({ response, meshId }: { response: string; meshId?: number }) {
  return (
          <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={url => BUILDMESH_LINK.test(url) ? url : defaultUrlTransform(url)}
            components={{ a: ({ href, children }) => {
              if (href && BUILDMESH_LINK.test(href)) return <button type="button" className="text-accent-violet-strong underline" onClick={() => { followBuildmeshLink(href, meshId); }}>{children}</button>;
              return <SafeLink url={href ?? ''}>{children}</SafeLink>;
            } }}>{response}</ReactMarkdown>
  );
}
