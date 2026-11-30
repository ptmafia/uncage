---
title: "Concepts"
description: "How the hub, the agent and capability grants work together."
---

## Website and hub

Your site hosts the hub and the browser UI on the same origin. The hub authenticates users, stores sessions and events and delivers commands. The agent executes the work on the user’s computer, enforcing its local grant. See [deployment modes](/docs/start/choose-deployment-mode/).

## Machine and agent

Each computer pairs to a signed-in site account. The agent opens the connection and can connect to several sites, each with its own workspace and grant. See [Pairing](/docs/concepts/pairing/) and [Grants](/docs/concepts/grants/).

## Sessions, runs and events

A session is a conversation on one computer. A run is one prompt and its resulting work. The hub appends ordered events such as `run.started` and `message.delta`. A client can reload or resume from its last cursor. The agent keeps an outbox until the hub acknowledges delivery.

## Approvals and permission tiers

Users authorize an individual action when it requires approval. The agent checks each decision against the local grant. The tiers `read`, `write` and `grant` limit what a run can ask for. See the [trust model](/docs/concepts/trust-model/) and [runtime capabilities](/docs/reference/runtimes/).
