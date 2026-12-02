import type { Journey } from "../../src/lib/tour/types.ts";

export const openingAPreview: Journey = {
  id: "opening-a-preview",
  title: "Opening a preview",
  summary:
    "A dev server inside a pylon gets an HTTPS address that any device on the tailnet can open.",
  steps: [
    {
      id: "declare-or-publish",
      label: "Publish",
      kind: "call",
      title: "A service declares a preview, or a port is published",
      body: `There are two ways to get a preview. A project can declare a service with a preview in \`.nexus/services.yaml\`. Or a person or the agent publishes a port that something in the pylon already listens on: \`nexus preview\` from outside, or the pylon's own \`nexus\` command from inside.

The call from inside goes to the name \`nexus.pylon\`. The node catches it and names the calling pylon from its VM, so the pylon needs no token to ask.`,
      calls: [
        { from: "cli", to: "api", label: "POST …/previews" },
        { from: "api", to: "probe", label: "link the port" },
        { from: "workspace", to: "probe", label: "nexus preview" }
      ],
      code: [
        { path: "src/services-file.ts", symbol: "parseServicesFile" },
        { path: "src/preview-links.ts", symbol: "linkTarget" }
      ]
    },
    {
      id: "a-port",
      label: "Port",
      kind: "storage",
      title: "The control plane gives the preview a port for life",
      body: `The probe reports the pylon's services. The reconcile loop gives each one that wants a preview an HTTPS port from the node's range. The port stays with the pylon for as long as the thread lives, so the address survives every pause.

A new port changes the pylon's spec. So the loop sends a spawn job to a pylon that already runs.`,
      calls: [
        { from: "reconciler", to: "probe", label: "services observed", back: true },
        { from: "reconciler", to: "registry", label: "allocate a port" },
        { from: "reconciler", to: "probe", label: "PUT a spawn job" }
      ],
      callout: {
        kind: "key-idea",
        text: "A spawn job means \"make the pylon match this spec\". Booting it is only one of the things that can take."
      },
      code: [
        { path: "src/control/live.ts", symbol: "pylonLive" },
        { path: "src/public-urls.ts", symbol: "publicUrls" }
      ]
    },
    {
      id: "tailscale-serve",
      label: "Serve",
      kind: "call",
      title: "The probe publishes the port with tailscale serve",
      body: `The probe reads what \`tailscale serve\` publishes now, adds the ports this pylon should have, and removes the ones it should not. Each entry ends TLS with the node's own certificate and passes the request to one gateway on the probe's loopback.

The address is the node's tailnet name and the port. The probe then requests it once itself, so the first real visit is not the slow one.`,
      calls: [
        { from: "probe", to: "previews", label: "converge the entries" },
        { from: "previews", to: "tailnet" }
      ],
      code: [
        { path: "src/probe/serve.ts", symbol: "planServe" },
        { path: "src/tailscale.ts", symbol: "selfDnsName" }
      ]
    },
    {
      id: "a-request",
      label: "Request",
      kind: "call",
      title: "A request crosses into the pylon",
      body: `You open the address. The request does not pass the control plane: it goes to the node. The gateway reads the port from the \`Host\` header to find the pylon.

Gondolin lets the node reach only the pylon's 127.0.0.1. So each preview goes to a relay port inside the pylon, and the relay carries on to the app, whether it listens on 127.0.0.1 or on \`::1\`. The app gets plain HTTP with the public \`Host\` and \`X-Forwarded-Proto: https\`.`,
      calls: [
        { from: "browser", to: "previews", label: "HTTPS" },
        { from: "previews", to: "workspace", label: "plain HTTP, via the relay" }
      ],
      code: [
        { path: "src/probe/gateway.ts", symbol: "startGateway" },
        { path: "src/pylon-vm/relay.ts", symbol: "startRelay" }
      ]
    },
    {
      id: "rewrites",
      label: "Headers",
      kind: "insight",
      title: "Two small rewrites keep the page on HTTPS",
      body: `An app that ignores \`X-Forwarded-Proto\` thinks it is served over plain HTTP. It redirects to \`http://\`, and it links its scripts and its live-reload socket the same way. The browser would follow the redirect to a port that does not answer, and block the rest as mixed content.

So the gateway rewrites a redirect to the preview's own \`http://\` address into \`https://\`. And it adds one header, \`Content-Security-Policy: upgrade-insecure-requests\`, which makes the browser fetch everything else over HTTPS. It does not touch the page's body.`,
      calls: [{ from: "browser", to: "previews", label: "the rewritten response", back: true }],
      callout: {
        kind: "watch-out",
        text: "The browser then also upgrades a link from the preview to a plain-HTTP port on the same node name, such as the dashboard's HTTP listener, and that link fails with a TLS error."
      },
      code: [{ path: "src/probe/gateway.ts", symbol: "toBrowser" }]
    },
    {
      id: "a-paused-pylon",
      label: "Asleep",
      kind: "background",
      title: "A visit to a paused pylon wakes it",
      body: `The entry in \`tailscale serve\` stays when a pylon pauses, so the address still answers. The gateway reports the hit on the probe's observe stream, at most once a minute for each preview. The reconcile loop counts it as a person being active, and wakes the pylon.

Meanwhile the browser gets a small page that reloads every 3 seconds. When the app is back, the next reload shows it.`,
      calls: [
        { from: "browser", to: "previews", label: "a visit" },
        { from: "reconciler", to: "probe", label: "a preview was hit", back: true },
        { from: "reconciler", to: "registry", label: "a person was active" },
        { from: "reconciler", to: "probe", label: "PUT the spawn job" }
      ],
      code: [
        { path: "src/probe/gateway.ts", symbol: "PreviewHit" },
        { path: "src/control/reconcile.ts", symbol: "ingest" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      kind: "recap",
      title: "A stable address on a machine that sleeps",
      body: `The control plane decides which port a preview has. The node publishes it and carries each request into the pylon. The request itself never passes the control plane.

The address outlives every pause, and opening it is enough to bring the app back.`
    }
  ]
};
