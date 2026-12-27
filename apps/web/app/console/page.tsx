import type { Metadata } from 'next';
import { Workspace } from '../../components/workspace';
export const metadata: Metadata = { title: 'Continuity workspace', robots: { index: false, follow: false } };
export default function Console() {
  return <Workspace />;
}
