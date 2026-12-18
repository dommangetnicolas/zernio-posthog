export default function Home() {
  return (
    <main>
      <h1>zernio-posthog</h1>
      <p>
        This service receives Zernio webhooks and sends social post metrics to PostHog. It has no UI.
      </p>
      <ul>
        <li>
          Webhook: <code>POST /api/webhooks/zernio/&lt;workspace&gt;</code>
        </li>
        <li>
          Status: <a href="/api/health">/api/health</a>
        </li>
      </ul>
    </main>
  );
}
