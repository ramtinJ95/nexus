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
      title: "Declare a preview, or publish a port",
      lead: "There are two ways to get a preview. A project declares a service with a preview in `.nexus/services.yaml`. Or a person or the agent publishes a port that something in the pylon, the thread's microVM, already listens on.",
      calls: [
        {
          from: "cli",
          to: "api",
          label: "POST …/previews",
          does: "`nexus preview`, run from outside the pylon, asks the control plane to publish a port."
        },
        {
          from: "api",
          to: "probe",
          label: "link the port",
          does: "Tells the probe, the agent on the pylon's machine, to link the port."
        },
        {
          from: "workspace",
          to: "probe",
          label: "nexus preview",
          does: "The pylon's own `nexus` command asks from inside. Its call goes to the name `nexus.pylon`, and the node catches it."
        }
      ],
      points: [
        "The node, the machine the pylon runs on, names the calling pylon from its VM. So the pylon needs no token to ask."
      ],
      code: [
        { path: "src/services-file.ts", symbol: "parseServicesFile" },
        { path: "src/pylon-vm/preview-links.ts", symbol: "linkTarget" }
      ]
    },
    {
      id: "a-port",
      label: "Port",
      title: "The preview gets a port for life",
      lead: "Each preview gets an HTTPS port from the **reconcile loop**, and keeps it. The port stays with the pylon for as long as the thread lives, so the address survives every pause.",
      calls: [
        {
          from: "reconciler",
          to: "probe",
          label: "services observed",
          back: true,
          does: "The probe reports the pylon's services."
        },
        {
          from: "reconciler",
          to: "registry",
          label: "allocate a port",
          does: "Allocates a port from the node's range to each service that wants a preview."
        },
        {
          from: "reconciler",
          to: "probe",
          label: "PUT a spawn job",
          does: "Sends a spawn job to a pylon that already runs, because a new port changes the pylon's spec."
        }
      ],
      callout: {
        kind: "key-idea",
        text: "A spawn job means \"make the pylon match this spec\". Booting it is only one of the things that can take."
      },
      code: [
        { path: "src/control/live.ts", symbol: "pylonLive" },
        { path: "src/backends/public-urls.ts", symbol: "publicUrls" }
      ]
    },
    {
      id: "tailscale-serve",
      label: "Serve",
      title: "The probe publishes the port",
      lead: "The **probe** brings what `tailscale serve` publishes in line with the ports this pylon should have. The preview's address is the node's tailnet name and the port.",
      calls: [
        {
          from: "probe",
          to: "previews",
          label: "converge the entries",
          does: "Reads what `tailscale serve` publishes now, adds the ports this pylon should have, and removes the ones it should not."
        },
        {
          from: "previews",
          to: "tailnet",
          does: "Each entry ends TLS with the node's own certificate and passes the request to one gateway on the probe's loopback."
        }
      ],
      points: [
        "The probe then requests the address once itself, so the first real visit is not the slow one."
      ],
      code: [
        { path: "src/probe/serve.ts", symbol: "planServe" },
        { path: "src/tailscale.ts", symbol: "selfDnsName" }
      ]
    },
    {
      id: "a-request",
      label: "Request",
      title: "A request crosses into the pylon",
      lead: "You open the address. The request does not pass the control plane. It goes to the node, and the **previews** gateway carries it into the pylon.",
      calls: [
        {
          from: "browser",
          to: "previews",
          label: "HTTPS",
          does: "Arrives at the node's gateway, which reads the port from the `Host` header to find the pylon."
        },
        {
          from: "previews",
          to: "workspace",
          label: "plain HTTP, via the relay",
          does: "Goes to a relay port inside the pylon. The relay carries on to the app, whether it listens on 127.0.0.1 or on `::1`."
        }
      ],
      points: [
        "The relay is there because Gondolin, which the pylon's VM runs on, lets the node reach only the pylon's 127.0.0.1.",
        "The app gets plain HTTP with the public `Host` and `X-Forwarded-Proto: https`."
      ],
      code: [
        { path: "src/probe/gateway.ts", symbol: "startGateway" },
        { path: "src/pylon-vm/relay.ts", symbol: "startRelay" }
      ]
    },
    {
      id: "rewrites",
      label: "Headers",
      title: "Two rewrites keep the page on HTTPS",
      lead: "An app that ignores `X-Forwarded-Proto` thinks it is served over plain HTTP. The **previews** gateway corrects its responses in two small ways, and does not touch the page's body.",
      calls: [
        {
          from: "browser",
          to: "previews",
          label: "the rewritten response",
          back: true,
          does: "The response comes back with its redirect rewritten and one header added."
        }
      ],
      points: [
        "**The problem.** The app redirects to `http://`, and links its scripts and its live-reload socket the same way. The browser would follow the redirect to a port that does not answer, and block the rest as mixed content.",
        "**The redirect.** The gateway rewrites a redirect to the preview's own `http://` address into `https://`.",
        "**The rest.** The added header is `Content-Security-Policy: upgrade-insecure-requests`, which makes the browser fetch everything else over HTTPS."
      ],
      callout: {
        kind: "watch-out",
        text: "The browser then also upgrades a link from the preview to a plain-HTTP port on the same node name, such as the dashboard's HTTP listener, and that link fails with a TLS error."
      },
      code: [{ path: "src/probe/gateway.ts", symbol: "toBrowser" }]
    },
    {
      id: "a-paused-pylon",
      label: "Asleep",
      title: "A visit to a paused pylon wakes it",
      lead: "The entry in `tailscale serve` stays when a pylon pauses, so the address still answers. A visit is enough for the **reconcile loop** to wake the pylon.",
      calls: [
        {
          from: "browser",
          to: "previews",
          label: "a visit",
          does: "Arrives while the pylon is paused. The browser gets a small page that reloads every 3 seconds."
        },
        {
          from: "reconciler",
          to: "probe",
          label: "a preview was hit",
          back: true,
          does: "The gateway reports the hit on the probe's observe stream, at most once a minute for each preview."
        },
        {
          from: "reconciler",
          to: "registry",
          label: "a person was active",
          does: "Counts the hit as a person being active."
        },
        {
          from: "reconciler",
          to: "probe",
          label: "PUT the spawn job",
          does: "Wakes the pylon with a spawn job."
        }
      ],
      facts: [
        { label: "A hit is reported at most", value: "once a minute per preview" },
        { label: "The page reloads every", value: "3 s" }
      ],
      points: ["When the app is back, the next reload shows it."],
      code: [
        { path: "src/probe/gateway.ts", symbol: "PreviewHit" },
        { path: "src/control/reconcile.ts", symbol: "ingest" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      title: "A stable address on a machine that sleeps",
      lead: "The address outlives every pause, and opening it is enough to bring the app back.",
      points: [
        "The control plane decides which port a preview has.",
        "The node publishes the port and carries each request into the pylon.",
        "The request itself never passes the control plane."
      ],
      recap: true
    }
  ]
};
