// Ticket short names (design 01, "Ticket"): safe as a git branch, a directory and a docker
// compose project name.

const PLAYBOOK_MAX = 16;
const WORDS_MAX = 4;
const TITLE_MAX = 24;
const ID_CHARS = 6;

/**
 * `<playbook>-<up to 4 title words>-<last 6 characters of the id>`, lowercase ASCII letters,
 * digits and `-`, at most 48 characters. A title without ASCII words gives
 * `<playbook>-<id end>`. Pure: the same inputs give the same name.
 */
export function shortNameFor(playbook: string, title: string, id: string): string {
  const pb = words(playbook).join('-').slice(0, PLAYBOOK_MAX).replace(/-+$/, '') || 'ticket';
  const picked: string[] = [];
  let length = 0;
  for (const word of words(title).slice(0, WORDS_MAX)) {
    const next = length === 0 ? word.length : length + 1 + word.length;
    if (next > TITLE_MAX) {
      if (picked.length === 0) picked.push(word.slice(0, TITLE_MAX));
      break;
    }
    picked.push(word);
    length = next;
  }
  const end = id
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(-ID_CHARS);
  return [pb, ...picked, end].filter((part) => part !== '').join('-');
}

/** Lowercase ASCII words: accents stripped, everything else a separator. */
function words(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');
}
