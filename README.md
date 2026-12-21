# Tomato Live

Real-time order dispatch and live tracking backend with
concurrency-safe rider assignment and evidence-based AI support.

**AI Open Hackathon | Round 2 | Software Engineer (Backend)**

---

## Overview

Tomato Live is a backend system designed for a food delivery
platform operating at 50,000 orders per day in a single city.

The project focuses on reliable order processing, asynchronous
rider dispatch, real-time delivery tracking, payment verification
and AI-powered customer support.

## Core Engineering Objectives

- Prevent duplicate rider assignments under concurrent operations.
- Enforce rider capacity throughout the delivery lifecycle.
- Dispatch orders asynchronously through a durable queue.
- Support high-frequency geospatial location updates.
- Provide real-time tracking and dynamically calculated ETAs.
- Verify payment events and prevent duplicate processing.
- Generate AI responses grounded in verified operational data.

## Feature Roadmap

| ID | Feature | Status |
|---|---|---|
| M1 | JWT authentication and role-based authorization | Planned |
| M2 | Order state machine and idempotency | Planned |
| M3 | Geospatial rider location management | Planned |
| M4 | Concurrent asynchronous dispatch | Planned |
| M5 | Real-time tracking and dynamic ETA | Planned |
| M6 | Signed payment webhook verification | Planned |
| M7 | Tool-based AI customer support | Planned |
| G1 | Dispatch concurrency integration tests | Planned |
| G2 | Order and moving rider simulator | Planned |
| B1 | Two-order route batching | Planned |
| B2 | Surge-aware assignment | Planned |
| B3 | API rate limiting | Planned |

## Order Lifecycle

PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED

Order transitions will be governed by actor permissions,
payment verification and cancellation rules.

## API Contract

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/orders` | Create an idempotent order |
| POST | `/api/orders/:id/status` | Update order status |
| POST | `/api/riders/:id/location` | Update rider location |
| GET | `/api/riders/:id/offers` | Retrieve delivery offers |
| POST | `/api/riders/:id/offers/:offerId/accept` | Accept an offer |
| GET | `/api/orders/:id` | Retrieve order details |
| GET | `/api/orders/:id/track` | Subscribe to live tracking |
| POST | `/api/payments/webhook` | Process signed payment events |
| POST | `/api/support/ask` | AI-powered order support |
| POST | `/api/eval/actors` | Generate evaluation actors |
| GET | `/docs` | OpenAPI documentation |

## Engineering Targets

| Parameter | Target |
|---|---:|
| Daily order volume | 50,000 |
| Concurrent evaluation riders | 100 |
| Evaluation orders | 300 |
| Evaluation duration | 120 seconds |
| Rider location interval | 5 seconds |
| Rider offline threshold | 60 seconds |
| Offer acceptance timeout | 30 seconds |
| Duplicate assignments | 0 |
| Rider capacity violations | 0 |

These are engineering and evaluation targets.
Measured performance results will be published after testing.

## Architecture

The proposed architecture follows a modular monolith with
asynchronous background processing and clearly separated
business responsibilities.

Detailed architecture, database design and technical
trade-offs will be documented in ARCHITECTURE.md.

## Setup and Deployment

Local setup instructions, environment configuration,
test credentials and deployment details will be added
during implementation.

## Testing Strategy

- Unit testing
- API integration testing
- Concurrent dispatch race testing
- Payment webhook verification
- Real-time tracking validation
- AI response grounding evaluation
- Workload simulation and benchmarking

## AI Usage Log

| Date | Tool | Purpose |
|---|---|---|
| 21 Dec 2026 | ChatGPT | Requirement analysis, technical research, architecture evaluation and initial documentation assistance |

## Project Status

Requirements analysis and system design in progress.
