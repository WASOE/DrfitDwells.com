import { Canvas, Row, Card, Pill, Grid, Table, Swatch, Heading, Text, useHostTheme } from '@cursor/canvas';
import { useEffect, useState } from 'react';

export default function ProductionReadinessCanvas() {
  const theme = useHostTheme();
  const [data, setData] = useState<{
    apiStatus: any;
    workerStatus: any;
    frontendStatus: any;
    configStatus: any;
    publicStatus: any;
    blockers: any[];
    readinessSummary: {
      category: string;
      status: 'ok' | 'warning' | 'blocked';
      details: string;
      count: number;
      total: number;
    }[];
  }>({
    apiStatus: null,
    workerStatus: null,
    frontendStatus: null,
    configStatus: null,
    publicStatus: null,
    blockers: [],
    readinessSummary: []
  });

  useEffect(() => {
    // Simulated data - in a real canvas this would come from API calls
    const mockData = {
      apiStatus: {
        liveSha: '28aaf00651d7d365d538f0ddcea303748d20ff27',
        acceptedSha: '14ce35ed79c4334df952fedc6eda1b74d5663b7c',
        manifestHashMatch: true,
        listenerActive: true,
        healthStatus: 'OK',
        paymentContract: 'checkout-payment-v2-finalize-1',
        fileCount: 1103,
        badFiles: 0
      },
      workerStatus: {
        ok: true,
        roles: [
          { id: 'confirmation', required: true, apps: [{ status: 'online', releaseSha: '28aaf006...' }] },
          { id: 'arrival', required: true, apps: [{ status: 'online', releaseSha: '28aaf006...' }] },
          { id: 'finalize', required: true, apps: [{ status: 'online', releaseSha: '28aaf006...' }] },
          { id: 'reconciler', required: true, apps: [{ status: 'online', releaseSha: '28aaf006...' }] },
          { id: 'hold-expiry', required: true, apps: [{ status: 'online', releaseSha: '28aaf006...' }] },
          { id: 'split-payment', required: true, apps: [{ status: 'online', releaseSha: '28aaf006...' }] }
        ],
        issues: [],
        processIdentityMatches: true
      },
      frontendStatus: {
        liveSha: '1439be051323fa85c8d4706c8f0d3172a5363196',
        fileCount: 767,
        badFiles: 2,
        drift: [
          {
            path: 'legal/cancellation-policy-2026-12-01-v3.bg.pdf',
            expectedSize: 39382,
            actualSize: 51356,
            expectedSha256: '06225d34e1be96f54f34c8d39596c71e20f56237cc3fba49c475950bebf77786',
            actualSha256: '9ae23a3e704514a0e6dad5774c1cc2e7d504b714cff3f640f12080312ef603cb'
          },
          {
            path: 'legal/cancellation-policy-2026-12-01-v3.pdf',
            expectedSize: 34311,
            actualSize: 45255,
            expectedSha256: '3d4a4f015bf22e7fc63e323139128b3a3a901c8fdf109defe51ebe375f43f03c',
            actualSha256: '6b0f00cf41d0b6b4f1e6e8a954f65c436be70e56f417a27ede6764b98d774193'
          }
        ],
        artifactAvailable: true,
        artifactExpired: false
      },
      configStatus: {
        envFileExists: true,
        envMode: '0o600',
        requiredKeys: {
          MONGODB_URI: true,
          STRIPE_SECRET_KEY: true,
          STRIPE_WEBHOOK_SECRET: true,
          ADMIN_JWT_SECRET: true,
          CHECKOUT_SESSION_V2: true,
          FINALIZE_INTENT_PERSIST: true,
          FINALIZE_INTENT_REQUIRED_FOR_PI: true,
          ARRIVAL_EMAIL_V2: true
        },
        missingKeys: ['OPS_VERIFY_TOKEN', 'APP_URL', 'VITE_STRIPE_PUBLISHABLE_KEY'],
        prerequisites: {
          nodeModules: true,
          uploadsSymlink: true,
          pm2Dump: true,
          sharedAssets: true,
          stateDir: true
        }
      },
      publicStatus: {
        frontendRoutes: [
          { route: '/', status: 200, contentType: 'text/html' },
          { route: '/search', status: 200, contentType: 'text/html' },
          { route: '/checkout', status: 200, contentType: 'text/html' },
          { route: '/wishlist/', status: 200, contentType: 'text/html' },
          { route: '/bg/wishlist/', status: 200, contentType: 'text/html' },
          { route: '/legal/cancellation-policy-2026-12-01-v3.pdf', status: 200, contentType: 'application/pdf' },
          { route: '/api/health', status: 200, contentType: 'application/json' }
        ],
        apiCapabilities: {
          checkoutSessionV2: true,
          finalizeIntentPersist: true,
          finalizeIntentRequiredForPi: true,
          requiresFinalizeIntentPayload: true,
          paymentContractVersion: 'checkout-payment-v2-finalize-1'
        }
      },
      blockers: [
        {
          id: 'frontend-drift',
          severity: 'blocked',
          description: 'Frontend inventory drift: 2 legal PDFs differ from release manifest',
          details: 'Legal PDF files have different sizes and SHA256 hashes than recorded in inventory',
          resolution: 'Requires authorized owner to resolve or explicitly account for drift before release activation'
        }
      ],
      readinessSummary: [
        { category: 'API Release', status: 'ok', details: 'Live B3.0 SHA matches manifest, all 1103 files hash correctly', count: 1103, total: 1103 },
        { category: 'Worker Provenance', status: 'ok', details: 'All 6 required workers online with correct release SHA', count: 6, total: 6 },
        { category: 'Process Identity', status: 'ok', details: 'PM2 and /proc identities match across all processes', count: 7, total: 7 },
        { category: 'Frontend Release', status: 'blocked', details: '2/767 files differ from inventory (legal PDFs)', count: 765, total: 767 },
        { category: 'Configuration', status: 'ok', details: 'Env file secure, required keys present, prerequisites met', count: 8, total: 8 },
        { category: 'Public Access', status: 'ok', details: 'All tested routes respond correctly', count: 7, total: 7 }
      ]
    };
    setData(mockData);
  }, []);

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'ok': return 'success';
      case 'warning': return 'warning';
      case 'blocked': return 'danger';
      default: return 'neutral';
    }
  };

  const getStatusIcon = (status: string) => {
    switch (status) {
      case 'ok': return '✓';
      case 'warning': return '⚠';
      case 'blocked': return '✗';
      default: return '?';
    }
  };

  return (
    <Canvas title="B1 Production Readiness Assessment" subtitle="Independent implementation ACCEPTED at SHA 14ce35ed79c4334df952fedc6eda1b74d5663b7c">
      <Row>
        <Card variant="borderless">
          <Heading level={3}>Release Context</Heading>
          <Text>
            <strong>PR #101</strong> is open, mergeable, and clean against master <code>28aaf006…</code>.
            <br />
            <strong>B1 implementation</strong> accepted at SHA <code>14ce35ed79c4334df952fedc6eda1b74d5663b7c</code>.
            <br />
            <strong>Production API</strong> is B3.0 (<code>paymentContractVersion: checkout-payment-v2-finalize-1</code>).
            <br />
            <strong>Payments remain enabled</strong> throughout assessment.
          </Text>
        </Card>
      </Row>

      <Row>
        <Card>
          <Heading level={3}>Readiness Summary</Heading>
          <Grid cols={2}>
            {data.readinessSummary.map((item, index) => (
              <Card key={index} variant="borderless">
                <Row>
                  <Pill tone={getStatusColor(item.status)}>
                    {getStatusIcon(item.status)} {item.category}
                  </Pill>
                  <Text size="small">{item.details}</Text>
                  <Text size="small">
                    {item.count}/{item.total} items
                  </Text>
                </Row>
              </Card>
            ))}
          </Grid>
        </Card>
      </Row>

      <Row>
        <Grid cols={2}>
          <Card>
            <Heading level={3}>API Status</Heading>
            {data.apiStatus && (
              <>
                <Row>
                  <Text><strong>Live SHA:</strong> <code>{data.apiStatus.liveSha}</code></Text>
                  <Text><strong>Accepted SHA:</strong> <code>{data.apiStatus.acceptedSha}</code></Text>
                </Row>
                <Row>
                  <Pill tone={data.apiStatus.manifestHashMatch ? 'success' : 'danger'}>
                    Manifest Hash: {data.apiStatus.manifestHashMatch ? '✓ Match' : '✗ Mismatch'}
                  </Pill>
                  <Pill tone={data.apiStatus.listenerActive ? 'success' : 'danger'}>
                    Listener: {data.apiStatus.listenerActive ? '✓ Active' : '✗ Inactive'}
                  </Pill>
                </Row>
                <Row>
                  <Text><strong>Health:</strong> {data.apiStatus.healthStatus}</Text>
                  <Text><strong>Payment Contract:</strong> {data.apiStatus.paymentContract}</Text>
                </Row>
                <Row>
                  <Text><strong>Files:</strong> {data.apiStatus.fileCount} total, {data.apiStatus.badFiles} mismatched</Text>
                </Row>
              </>
            )}
          </Card>

          <Card>
            <Heading level={3}>Worker Provenance</Heading>
            {data.workerStatus && (
              <>
                <Row>
                  <Pill tone={data.workerStatus.ok ? 'success' : 'danger'}>
                    {data.workerStatus.ok ? '✓ All Workers OK' : '✗ Worker Issues'}
                  </Pill>
                  <Pill tone={data.workerStatus.processIdentityMatches ? 'success' : 'warning'}>
                    Process Identity: {data.workerStatus.processIdentityMatches ? '✓ Match' : '⚠ Mismatch'}
                  </Pill>
                </Row>
                <Table
                  data={data.workerStatus.roles.map(role => ({
                    Role: role.id,
                    Required: role.required ? 'Yes' : 'No',
                    Status: role.apps[0]?.status || 'missing',
                    Release: role.apps[0]?.releaseSha?.slice(0, 8) || 'unknown'
                  }))}
                  columns={[
                    { key: 'Role', header: 'Role' },
                    { key: 'Required', header: 'Required' },
                    { key: 'Status', header: 'Status' },
                    { key: 'Release', header: 'Release' }
                  ]}
                />
                {data.workerStatus.issues.length > 0 && (
                  <Row>
                    <Text size="small" tone="danger">
                      Issues: {data.workerStatus.issues.length} found
                    </Text>
                  </Row>
                )}
              </>
            )}
          </Card>
        </Grid>
      </Row>

      <Row>
        <Card>
          <Heading level={3}>Frontend Status</Heading>
          {data.frontendStatus && (
            <>
              <Row>
                <Text><strong>Live SHA:</strong> <code>{data.frontendStatus.liveSha}</code></Text>
                <Text><strong>Files:</strong> {data.frontendStatus.fileCount} total</Text>
                <Pill tone={data.frontendStatus.badFiles === 0 ? 'success' : 'danger'}>
                  Inventory: {data.frontendStatus.badFiles === 0 ? '✓ Clean' : `✗ ${data.frontendStatus.badFiles} mismatched`}
                </Pill>
              </Row>
              
              {data.frontendStatus.drift.length > 0 && (
                <>
                  <Heading level={4}>Inventory Drift</Heading>
                  <Table
                    data={data.frontendStatus.drift.map(d => ({
                      File: d.path,
                      'Expected Size': d.expectedSize.toLocaleString(),
                      'Actual Size': d.actualSize.toLocaleString(),
                      'Size Diff': `${((d.actualSize - d.expectedSize) / d.expectedSize * 100).toFixed(1)}%`,
                      'Hash Match': '✗ Mismatch'
                    }))}
                    columns={[
                      { key: 'File', header: 'File' },
                      { key: 'Expected Size', header: 'Expected Size' },
                      { key: 'Actual Size', header: 'Actual Size' },
                      { key: 'Size Diff', header: 'Size Diff' },
                      { key: 'Hash Match', header: 'Hash Match' }
                    ]}
                  />
                </>
              )}
              
              <Row>
                <Pill tone={data.frontendStatus.artifactAvailable ? 'success' : 'warning'}>
                  Artifact: {data.frontendStatus.artifactAvailable ? '✓ Available' : '⚠ Missing'}
                </Pill>
                <Pill tone={data.frontendStatus.artifactExpired ? 'warning' : 'neutral'}>
                  Expired: {data.frontendStatus.artifactExpired ? '⚠ Yes' : '✓ No'}
                </Pill>
              </Row>
            </>
          )}
        </Card>
      </Row>

      <Row>
        <Card>
          <Heading level={3}>Release Blockers</Heading>
          {data.blockers.length === 0 ? (
            <Text tone="success">No release blockers identified.</Text>
          ) : (
            <>
              {data.blockers.map((blocker, index) => (
                <Card key={index} variant="borderless">
                  <Row>
                    <Pill tone="danger">BLOCKED</Pill>
                    <Text><strong>{blocker.description}</strong></Text>
                  </Row>
                  <Row>
                    <Text size="small">{blocker.details}</Text>
                  </Row>
                  <Row>
                    <Text size="small" tone="warning">
                      <strong>Resolution required:</strong> {blocker.resolution}
                    </Text>
                  </Row>
                </Card>
              ))}
            </>
          )}
        </Card>
      </Row>

      <Row>
        <Card variant="borderless">
          <Heading level={3}>Next Steps</Heading>
          <Text>
            1. <strong>Frontend drift</strong> must be resolved by authorized owner before release activation
            <br />
            2. Prepare coordinated production release and attested rollback candidate
            <br />
            3. Perform final master compatibility verification
            <br />
            4. Execute guarded deployment plan when all blockers cleared
          </Text>
          <Text size="small" tone="neutral">
            Note: This assessment is read-only. No merge or deployment has been performed.
            Payments remain enabled on B3.0 production.
          </Text>
        </Card>
      </Row>
    </Canvas>
  );
}