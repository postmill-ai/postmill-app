const HTML_ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeNotificationText(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) => HTML_ENTITIES[character]
  );
}

/**
 * Notification `content` is plain text with a small amount of system-authored
 * emphasis. Escape the whole value first, then restore only the formatting
 * tags the notification service may emit. A user-controlled channel name,
 * post body or chat display name therefore renders literally instead of
 * injecting an element, attribute, link or remote image (KAN-1539).
 */
export function renderNotificationContent(content: string): string {
  const openTags: Record<string, number> = { strong: 0, em: 0 };

  return escapeNotificationText(content).replace(
    /&lt;(\/?)(strong|em)&gt;|&lt;br\s*\/?&gt;/gi,
    (match, slash: string | undefined, tag: string | undefined) => {
      if (!tag) return '<br>';

      const name = tag.toLowerCase();
      if (slash) {
        // A closing tag only becomes markup when its exact opening tag did.
        // Tags carrying attributes are never restored, so their closing tags
        // stay escaped and the whole payload renders literally.
        if (!openTags[name]) return match;
        openTags[name]--;
        return `</${name}>`;
      }

      openTags[name]++;
      return `<${name}>`;
    }
  );
}
