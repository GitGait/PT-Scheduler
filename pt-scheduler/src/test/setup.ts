import "fake-indexeddb/auto";
import "@testing-library/jest-dom/vitest";

// jsdom has no Element.scrollTo; real browsers do.
if (typeof Element !== "undefined" && !Element.prototype.scrollTo) {
    Element.prototype.scrollTo = () => {};
}
