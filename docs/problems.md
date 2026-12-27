---
title: Problem types - idempot-js
description: Explains the problem types that idempot-js defines for its error responses, and what to do when an API returns one of them.
---

# Problem types

An API that uses idempot-js returns errors as [RFC 9457](https://datatracker.ietf.org/doc/html/rfc9457) problem details. The `type` of an error is a link to its description. This page describes the types that idempot-js defines. The other types link to the Idempotency-Key draft of the IETF.

For all errors and their fields, see the [Error Reference](/reference/errors).

## Body nested too deeply {#body-nested-too-deeply}

The status is `400`, and `retryable` is `false`.

The JSON body of the request has more nested levels than the server can process. The server did not run the operation.

Send a body with fewer nested levels. You can use the same idempotency key.

The limit depends on the runtime of the server, and is not configurable. A body with 1000 nested levels is accepted.

## Request scope unavailable {#scope-unavailable}

The status is `503`, and `retryable` is `true`.

The server cannot find who owns the idempotency key, so it cannot know which records apply to the request. The server did not run the operation for this request.

Wait, then send the same request again with the same idempotency key.

If you operate the server, find the cause in its log, in an entry that starts with `Failed to find the scope of a request:`.

## Store unavailable {#store-unavailable}

The status is `503`, and `retryable` is `true`.

The server cannot read or write its idempotency records, so it cannot know if it already processed the request. The server did not run the operation for this request.

Wait, then send the same request again with the same idempotency key.

If you operate the server, find the cause in its log. See [Failure Behavior](/guide/configuration#failure-behavior).
