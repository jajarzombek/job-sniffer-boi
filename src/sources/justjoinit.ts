import { isObject } from "../ats/shape.ts";
import { type Source, SourceShapeError, toCompanies } from "./types.ts";

/** One chunk of Next.js flight data: `self.__next_f.push([1,"<JSON string>"])`. */
const PUSH = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;

/** The offers array; an `"offers":` key with a text value is a menu label, not the list. */
const OFFERS_KEY = '"offers":[';

/** The flight data of the page: every pushed string, decoded and joined in order. */
function flightData(body: string): string {
  return Array.from(body.matchAll(PUSH), ([, literal = '""']) => {
    try {
      return JSON.parse(literal) as string;
    } catch {
      throw new SourceShapeError("a flight data chunk is not a JSON string");
    }
  }).join("");
}

/** End index (exclusive) of the JSON array or object that opens at `start`, or -1 if it never closes. */
function endOfValue(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") {
      depth--;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

function offersOf(flight: string): unknown[] {
  const key = flight.indexOf(OFFERS_KEY);
  if (key === -1) throw new SourceShapeError("no offers array in the flight data");
  const start = key + OFFERS_KEY.length - 1;
  const end = endOfValue(flight, start);
  if (end === -1) throw new SourceShapeError("the offers array never closes");
  try {
    return JSON.parse(flight.slice(start, end)) as unknown[];
  } catch {
    throw new SourceShapeError("the offers array is not JSON");
  }
}

function companyNameOf(offer: unknown, index: number): string {
  const name = isObject(offer) ? offer.companyName : undefined;
  if (typeof name !== "string") {
    throw new SourceShapeError(`offers[${String(index)}].companyName must be a string`);
  }
  return name;
}

/** Just Join IT, filtered to remote offers: a Next.js page whose flight data holds an `offers` array. */
export const justJoinIt: Source = {
  name: "justjoinit",
  label: "Just Join IT",
  url: "https://justjoin.it/job-offers/remote",
  parse: (body) =>
    toCompanies(
      offersOf(flightData(body)).map((offer, index) => ({
        name: companyNameOf(offer, index),
        link: null,
      })),
    ),
};
