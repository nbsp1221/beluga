declare module 'html-encoding-sniffer' {
  export interface HtmlEncodingSnifferOptions {
    xml?: boolean;
    transportLayerEncodingLabel?: string;
    defaultEncoding?: string;
    maxPrescanBytes?: number;
  }

  export default function htmlEncodingSniffer(
    uint8Array: Uint8Array,
    options?: HtmlEncodingSnifferOptions,
  ): string;
}
