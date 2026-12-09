import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/**
 * Join class names and let later Tailwind utilities win over earlier conflicting ones.
 *
 * @param inputs - Class values: strings, arrays, objects with boolean values, or falsy values to skip.
 * @returns A single class string with conflicts resolved.
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/** Removes the `child` snippet prop from a component's props (shadcn-svelte helper). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WithoutChild<T> = T extends { child?: any } ? Omit<T, "child"> : T;

/** Removes the `children` snippet prop from a component's props (shadcn-svelte helper). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WithoutChildren<T> = T extends { children?: any } ? Omit<T, "children"> : T;

/** Removes both `children` and `child` snippet props (shadcn-svelte helper). */
export type WithoutChildrenOrChild<T> = WithoutChildren<WithoutChild<T>>;

/** Adds a nullable `ref` binding to a props type (shadcn-svelte helper). */
export type WithElementRef<T, U extends HTMLElement = HTMLElement> = T & { ref?: U | null };
