import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClaimSettlementSummary, type ClaimSettlementView } from '../components/claim-settlement-summary';

// Test harness accepts controlled fixture JSON, renders the production component, no provider calls or writes.
const value = JSON.parse(process.argv[2] ?? 'null') as ClaimSettlementView;
if (!value || typeof value.settlement !== 'string' || typeof value.paidUnits !== 'string')
  throw new Error('Fixture response required');
process.stdout.write(renderToStaticMarkup(createElement(ClaimSettlementSummary, { claim: value })));
