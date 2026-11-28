import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Option, Schema } from "effect";
import * as M from "@talkto/api/models";
import * as RV from "@talkto/api/reviews";
import "@plannotator/ui/styles.css";
import "@plannotator/ui/comment-card.css";
import "./frame.css";
import { configureViewer } from "./configure.js";
import { ReviewFrame } from "./app.js";

/*
  The review page's document view, in its own frame (review-frame.html). The document viewer's
  Tailwind styles, reset included, load only here, so no other page of TalkTo changes. The
  dashboard embeds it with the server and review IDs in the query (src/reviews.tsx).
*/
configureViewer("You");
const query = new URLSearchParams(location.search);
const serverId = Schema.decodeUnknownOption(M.ServerId)(query.get("server"));
const reviewId = Schema.decodeUnknownOption(RV.ReviewId)(query.get("review"));
const root = document.getElementById("root");
if (root !== null)
  createRoot(root).render(
    <StrictMode>
      {Option.isSome(serverId) && Option.isSome(reviewId) ? (
        <ReviewFrame serverId={serverId.value} reviewId={reviewId.value} />
      ) : (
        <p className="rf-status">This review link is incomplete. Open the review from TalkTo.</p>
      )}
    </StrictMode>,
  );
