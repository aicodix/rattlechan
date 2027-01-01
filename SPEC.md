# Rattlechan v0 — Draft Spec

2026-11-17 · Ahmet Inan

## NO ENCRYPTION. EVER.

> **Amateur radio rules forbid messages encoded to obscure their meaning. Rattlechan also runs on CB, PMR and other channels, and stays legal on the strictest channel it runs on. It will never encrypt anything, and requests to add encryption will be closed without discussion.**
>
> Every post is readable by anyone in range. Signatures are allowed because they prove who wrote a post without hiding what it says; hashes only name content. Anything that hides content (encryption, encrypted attachments, private codebooks) does not belong on the air or in this protocol.

## Status and principles

This is Rattlechan v0, the first public version of the protocol. Posts travel over the [ROBUSTO](https://github.com/aicodix/robusto) OFDM modem (8 to 61440 bytes per frame), optionally split by [HYDRA](https://github.com/xdsopl/hydra) and optionally signed with [CRYPTO](https://github.com/xdsopl/crypto).

- **Self-contained.** Nothing is sticky. Every post carries everything needed to show it and compute its ID, so it can be stored, bundled and retransmitted on its own. Avatars and key labels are decoration learned from other posts; a post is complete without them.
- **Optional layers.** Signing (CRYPTO) and splitting (HYDRA) are independent. A minimal client only parses records and computes BLAKE2s, and shows signed posts as unverified.
- **Keys are identity.** A public key is the only unique handle. Call signs get reassigned and names are ambiguous; both are labels.
- **The format allows, the client decides.** Anything that fits the payload is valid. What a station shows, relays or refuses to decode is local policy.
- **Lossy by design.** Stations keep the last frames as received, bounded by bytes, in two tiers so spam can't evict what matters, and rebuild the BBS tree from them at startup.
- **Little-endian everywhere.** No big-endian field anywhere in the protocol.

## Wire basics

A payload is a stream of records, read until a 0x00 byte or the end of the payload. All multi-byte integers are little-endian.

```
payload := record* [0x00 padding…]
record  := prefix | fixed | type length data
length  := u8 0..254              the length itself
         | 0xFF u24               length = 255 + u24 (little-endian)
```

- **One encoding per length.** Lengths below 255 must use the single byte; the long form starts at 255. Anything else is malformed.
- **End of payload.** Type 0x00 has no length and stops parsing. It only appears where the payload is padded: ROBUSTO and HYDRA both pad with zeros, so padding parses as the end. Records are never padded, so a 0x00 inside a record is malformed.
- **Fixed-size core records** carry no length either: Request-Post, Request-Root and the two Revokes. Their size follows from the type, and for Request-Root from its header. Skipping never needs it, since an unknown core type drops the frame.
- **Fixed-size optional records** (0x80–0xBF) carry no length: the type alone gives the size, in eight blocks of eight types, each block with one size: 0x80–0x87 1 byte, 0x88–0x8F 2, 0x90–0x97 4, 0x98–0x9F 6, 0xA0–0xA7 8, 0xA8–0xAF 12, 0xB0–0xB7 16, 0xB8–0xBF 32. A client skips one it doesn't know by that size, so new fixed-size types stay optional. Every record whose content has one fixed size goes here; a type with optional fields becomes separate types instead.
- **Prefixes** carry no length. They consist of a type and a fixed-size handle or a Text record as handle, and apply to exactly the next record.
- **Timestamps** are u32 Unix seconds (valid until 2106).

## Type number space

The class of a type follows from its number alone, so a parser knows what to do with types it has never seen.

| Range | Class | Length | Unknown type |
|---|---|---|---|
| 0x00 | End of payload | none | — |
| 0x01–0x1F | Prefix, must know | none | drop the frame |
| 0x20–0x2F | Core record, must know | yes, unless fixed-size | drop the frame |
| 0x30–0x7F | Optional record | yes | skip it |
| 0x80–0xBF | Optional record, fixed size | none, the block gives it | skip it |
| 0xC0–0xEF | Optional record | yes | skip it |
| 0xF0–0xFE | Must-understand record | yes | drop the innermost enclosing record, or the frame at the top level |
| 0xFF | Reserved | — | drop the frame |

| Type | Name | Contents |
|---|---|---|
| 0x01 | From-Call | call sign, 6 bytes base-40 |
| 0x02 | From-Name | Text record |
| 0x03 | To-Key | public key, 32 bytes |
| 0x04 | To-Call | call sign, 6 bytes base-40 |
| 0x05 | To-Name | Text record |
| 0x06 | To-Group-Name | Text record |
| 0x07 | To-Group-Key | group public key, 32 bytes |
| 0x20 | Signed | key[32] sig[64] records |
| 0x21 | Keyed | tag[16] records |
| 0x22 | Bundle | records |
| 0x23 | Topic | timestamp[4] subject (Text record) parts |
| 0x24 | Reply | timestamp[4] parent post ID[32] parts |
| 0x25 | Fragment | HYDRA block |
| 0x26 | Request-Post | post ID[32], no length |
| 0x27 | Request-Root | header[u16] root[16 or 32], no length |
| 0x28 | Revoke-Retired | nothing, no length |
| 0x29 | Revoke-Compromised | nothing, no length |
| 0x40 | Text-UTF-8 | text |
| 0x41 | Text-GB18030 | text |
| 0x42 | Text-Table | table index[1] text |
| 0x43 | Text-SCSU | text |
| 0x44–0x4F | text range | reserved for more text encodings |
| 0x50 | Audio | Codec2 (.c2) or Opus in Ogg file |
| 0x51 | Picture | PNG, JPEG, GIF, WebP, JPEG XL, AVIF or PHOTO picture or animation |
| 0x52 | Avatar | PNG, JPEG, GIF, WebP, JPEG XL, AVIF or PHOTO picture or animation |
| 0x53 | Voice-v1 | a coded voice of VOICE v1, as it is, only from before v2 |
| 0x54 | Voice | a coded voice of VOICE v2, as it is |
| 0x55 | Picture-Text | x[1] y[1] length[1] style[1] turn[1], then a Text record |
| 0x56 | Picture-Caption | style[1], then a Text record |
| 0x88 | Temperature | i16, 0.01 °C, no length |
| 0x89 | Humidity | u16, 0.01 % relative, no length |
| 0x8A | Voltage | u16, mV, no length |
| 0x90 | Pressure | u32, Pa, no length |
| 0x91 | Wind | direction[2] speed[2], no length |
| 0x92 | Altitude | i32, mm above mean sea level, no length |
| 0x98 | Picture-Sticker | x[1] y[1] shape[1] size[1] style[1] turn[1], no length |
| 0xA8 | Position | lat[4] lon[4] fix time[4], no length |
| 0xB8 | Mention | post ID[32], no length |
| 0xEF | MIME escape | type/subtype and name, each zero-terminated, then content |
| 0xF0… | Replaces, Retract, … | reserved for later |

New features go in the optional range unless old clients would misread the post without them; those go in 0xF0–0xFE. A new prefix or core type is a breaking change. Name handles and Topic subjects must be a record from the text range 0x40–0x4F; a client that doesn't know a text type there parses past it by its length and shows a short hash.

## Prefixes and handles

A prefix applies to exactly the next record, so handles cost only their type and handle, never a length. A chain of prefixes of different kinds describes one person: `From-Call From-Name` is “DL1ABC, named Ahmet”.

```
Signed[ From-Call From-Name Bundle[ To-Call Bundle[ Post Post ]
                                   To-Group-Name Post ] ]
```

- **Ordering rule.** Along a chain, each prefix type must be strictly greater than every prefix enclosing it, ignoring Bundle. This enforces From before To, forbids the same kind twice and makes the bytes canonical.
- **Bundle** (core record 0x22) applies the prefixes before it to all its children. Each child continues the chain from there. A Bundle with prefixes in force, its own or inherited, must have at least one child: an empty one is a prefix with no record after it.
- **Prefixes may precede** Topic, a bare record, Bundle or another prefix, never a request, a Revoke or a Fragment. A Reply takes From prefixes only, never To prefixes, directly or through a Bundle. Signed and Keyed start a fresh scope: prefixes go inside them, never in front.
- **Call signs** are up to 9 characters in ROBUSTO's base-40 alphabet, read as one base-40 number with the first character as the most significant digit, and stored as a 48-bit little-endian integer in 6 bytes. Character values: 0 = space, 1 = unused, 2 = `-`, 3 = `/`, 4–13 = `0`–`9`, 14–39 = `A`–`Z`; lower-case letters get the same values as upper case, so call signs are case-insensitive by construction. There is no padding: the number has as many digits as the call sign has characters. A value of 0 (an empty call sign), 40⁹ or more, or a digit 1, is malformed. SSIDs like DL1ABC-7 fit. The GUI can prefill call signs from the preamble.
- **Names** are a Text record in any of the three text types. Receivers compare them byte for byte and never decode to compare; they show the decoded text if the encoding is supported, otherwise a short hash. The Text record of a From-Name, To-Name or To-Group-Name holds at most 254 bytes, so its length is always the single byte; a longer one is malformed. Counting bytes, not characters, needs no decoding, and as the sender picks the smallest encoding, 254 bytes are about 250 characters of an alphabetic script and about 127 of CJK.
- **Several recipients** are reached through a group handle, never a list of call signs: the member list never goes on the air. Otherwise the message is duplicated.
- **Group handles.** A group name works like a channel; anyone can post. A group key is a key pair for the group; the GUI can show only posts the group key has re-signed, `Signed(group key, Signed(member, …))`.
- **Inbox matching** follows the handle: a key is exact, a call sign is shown with a note that call signs get reassigned, a name is “maybe for you”.
- **No forwarding.** To point someone at a post, write them a post that mentions its hash.

## Core records

Every parser must know these. A post enters the BBS tree only inside Signed; a Keyed post lands only in its owner's inbox; everything else is logged.

- **Signed** (0x20): `key[32] sig[64] records`. Ed25519 by CRYPTO over `CONTEXT ‖ records`. CRYPTO signs at most 2²³ bytes, so the records are at most 2²³ − 14 bytes; a larger Signed record is malformed. Several Signed records can share a payload. Signed may contain Signed (group-key endorsement). Anything else may go inside except Fragments: the reassembled payload is what gets signed. A signed request tells responders who is asking, so they can answer only keys they allow; signing requests is optional. Requests carry no timestamp, so a recorded signed request still verifies when replayed: it only proves who asked at some time, never when. Receivers verify before parsing the inside; a signature that fails is malformed and drops the whole frame, since it usually means corruption. Relays copy it as an opaque block.
- **Keyed** (0x21): `tag[16] records`, the tag being BLAKE2s-128 in keyed mode (output length 16 set in the parameter block, not a truncated BLAKE2s-256) over CONTEXT ‖ 0x02 ‖ records, keyed with a secret only a sensor and its owner know: exactly 32 random bytes generated by the client, never a typed password, so recorded posts can't be used to search for it offline. For devices too small or too thrifty to sign: 18 bytes instead of 98. It proves the content comes from the holder of the secret without hiding anything. Keyed holds Replies only, since a sensor only replies to its owner's Topic, so every protected reading has a timestamp and a post ID and a replay is recognised; no Topics, Bundles, prefixes, bare records, Fragments or requests, and not inside Signed or the other way round. Its post ID is the unsigned one. Only the owner can check that it arrived intact, so it never enters the public BBS tree: stations without the secret log it, like an unsigned post, and relays never relay it, since nobody else can tell whether it is intact. The owner's client finds the secret by the Reply's parent Topic ID (trying the few secrets of sensors sharing a Topic), and a verified post lands in the owner's inbox and the sensor's thread. A tag that matches no secret only means the post isn't from one of the owner's sensors: it is logged, never dropped for that. Each sensor has its own secret; if one is compromised, the owner replaces that secret.
- **Revoke**: two types without content or length, Revoke-Retired (0x28: a silent key, a key no longer used) and Revoke-Compromised (0x29: lost or stolen). Only counts directly inside the Signed record of the key it revokes, `Signed(key, Revoke)`, 99 bytes in all; anywhere else it is logged and ignored. Permanent: there is no un-revoke. Compromised overrides retired, never the other way round, so a thief can't soften the owner's revocation. A revocation names no successor key; moving trust to a new key is always the user's own decision. It works the same for personal and group keys.
- **Bundle** (0x22): records that share the prefixes in front of it.
- Topic (0x23) and Reply (0x24): see Post layout.
- **Fragment** (0x25): one HYDRA block; the record length is the block length. See Fragments.
- **Request-Post** (0x26): full 32-byte post ID, no length byte. Any station holding the post may answer, at whatever size suits it. Short prefixes are never used in requests.
- **Request-Root** (0x27): a u16 header, then a HYDRA root, no length byte. Header bits 0–9: number of blocks still needed minus 1 (1–1024); bits 10–14: reserved, must be 0; bit 15: hash flag as in HYDRA (0 = 16-byte root, 1 = 32-byte root). The record is then exactly 19 or 35 bytes with its type. Responders pick random indices. Answer in the same ROBUSTO family (QPSK/QAM 0–25 or BPSK 26–31) as the request, at the same or a lower index; a station may also ignore it.
- **Bare messages** are optional records outside a Post, such as Text (0x40–0x4F), Position or a sensor reading: a short message without timestamp, e.g. “Hungry” in 12 bytes. A sensor in the wild can send a bare reading, such as From-Call + Temperature in 10 bytes, and a beacon a bare From-Call + Position in 20; a station sending for itself can leave the call sign to the ROBUSTO preamble. Several bare records may share a payload or a Bundle, and their time is the arrival time. Not referenceable, never in the tree; logged, and shown in an inbox when a To prefix matches. Media and Mentions may go bare too, for experiments; the one bare record with an effect is a signed Avatar.

## Post layout

There are two kinds of post: a Topic starts a conversation, on a board or with one person, and always has a subject; a Reply names its parent. Both start with a u32 timestamp, set when the author finished writing it.

```
Topic := timestamp[4] subject:Text part*
Reply := timestamp[4] parent[32] part*
```

- **Fixed positions, no fields.** The subject is a Text record in any text encoding, mandatory in every Topic, and holds at most 254 bytes, as names do (Prefixes and handles); a longer one is malformed; replies show the root's subject. The parent is the full 32-byte post ID of the one post a reply answers. A reply with a subject or a Topic with a parent can't be written. Mention (0xB8), an exact link to another post, is the only optional field.
- **Where a post goes.** A Topic goes where its To prefixes send it: a board or a person. A Reply never has a To prefix: it goes where its parent is, and since its ID covers the parent ID, it belongs to exactly one conversation. It may carry From-Call and From-Name, so a key that only replies can still say who it is. Inboxes follow the whole conversation, not only the user's own posts, so a follow-up to the other side's own post still arrives. A station without the parent can fetch it with Request-Post. Where a post could still belong in more than one place, the GUI shows the alternative paths.
- **Parts:** at most one text part. Media parts follow the guideline in Client policy, not a format rule.
- **Empty posts** (no text, media, Mention, Position or sensor reading) are dropped; pings cover that case. A part of unknown type counts, so a post with a new media type still reaches old clients. A post holding only Mentions is valid: picking posts and a recipient is enough to point someone at them. A post may carry several Mentions, each post ID at most once.
- **Position (0xA8):** a WGS 84 point in the de facto binary convention of u-blox, MAVLink and Meshtastic: latitude, then longitude, each a little-endian i32 in units of 10⁻⁷ degrees (about 1 cm), then the fix time, the moment the receiver measured the point, as u32 Unix seconds in UTC: 12 bytes. The fix time belongs to the position and is independent of any post timestamp. A latitude outside ±90° or a longitude outside ±180° is malformed. At most one Position per post. A post holding only a Position is valid: “here I am” needs no text. Clients show it as a map pin and export it as a `geo:` URI (RFC 5870) or GPX.
- **Sensor readings (0x88–0x8A, 0x90–0x92):** common values, each its own fixed-size type, at most one of each per post, measured at the post's timestamp and, if present, its Position. Temperature: i16 in 0.01 °C. Humidity: u16 relative humidity in 0.01 %, 0–10000. Voltage: u16 battery voltage in millivolts (up to 65.5 V), so a station in the wild can report that it is alive and for how long. Pressure: u32 in pascals (101325 at sea level, a few hundred at burst altitude). Wind: direction the wind blows from, u16 in 0.01° clockwise from true north (0–35999), then speed u16 in 0.01 m/s. Altitude: i32 in millimetres above mean sea level (as in MAVLink; enough for balloons), from a GNSS fix or from pressure, so it stands alone or beside a Position. An out-of-range value is malformed. Other sensors get their own types when they are needed, never a generic telemetry container; gusts and the accuracy of a fix are left for later, each a type of its own.
- **File names only on MIME escape.** “Save as” uses the name a MIME escape carries; otherwise, and for every other media type, it names the file by the hex hash of its content plus the extension from the content type. Neither the name nor the type says what a file really contains.

**Text encodings.** UTF-8 is the default. GB 18030 gets its own type because it is the Chinese standard, a superset of GBK and GB 2312, and covers all of Unicode. SCSU (Unicode Technical Standard #6) gets its own type too: about one byte per character for alphabetic scripts, including the Indic and Southeast Asian scripts that have no legacy encoding at all, and about two for CJK, while covering all of Unicode. Text-SCSU content is at most 2²⁰ bytes, and like invalid UTF-8, invalid SCSU (a reserved tag, an undefined window, truncated input, an unpaired surrogate) is malformed; a client without an SCSU decoder can't tell and shows a short hash. Browsers don't decode it, so clients bring a small one, such as the [SCSU module](https://github.com/xdsopl/scsu) (plain JavaScript or 7 KB of WebAssembly; [try it in the browser](https://xdsopl.github.io/scsu/)). Every other encoding goes through the table type: one index byte into a frozen list based on the WHATWG Encoding Standard, which browsers decode with `TextDecoder`. The sender picks whichever encoding is smallest; receivers convert to UTF-8. Decoding follows the WHATWG Encoding Standard, as browsers implement it with `TextDecoder`; other decoders (ICU in Node.js, for example) differ for some encodings and are no reference. Senders need their own encoders, generated at startup by decoding every byte sequence with those decoders, and send only what decodes back to the same text.

**Encoding table (Text-Table index byte).** The WHATWG encodings in their order, without UTF-8 and GB 18030 (own types), GBK (decoded as GB 18030), ISO-8859-8-I (same bytes as ISO-8859-8), ISO-2022-JP (stateful), replacement, x-user-defined and UTF-16BE. New entries are only ever appended.

```
 0 IBM866         8 ISO-8859-10   16 windows-874    24 windows-1257
 1 ISO-8859-2     9 ISO-8859-13   17 windows-1250   25 windows-1258
 2 ISO-8859-3    10 ISO-8859-14   18 windows-1251   26 x-mac-cyrillic
 3 ISO-8859-4    11 ISO-8859-15   19 windows-1252   27 Big5
 4 ISO-8859-5    12 ISO-8859-16   20 windows-1253   28 EUC-JP
 5 ISO-8859-6    13 KOI8-R        21 windows-1254   29 Shift_JIS
 6 ISO-8859-7    14 KOI8-U        22 windows-1255   30 EUC-KR
 7 ISO-8859-8    15 macintosh     23 windows-1256   31 UTF-16LE
```

**Media codes** carry the common formats as they are, told by their first bytes, so they need no MIME type or file name; everything else goes in a MIME escape:

- **Audio** (0x50): an audio file as it is, its format told by its first bytes, never declared, as for Picture:
  - **Codec2**, a .c2 file as Codec2's tools write it: told by its magic C0 DE C2 and its 7-byte header, any version.
  - **Opus in Ogg**, an .opus file: an Ogg page (capture pattern "OggS", stream structure version 0) whose first packet is the OpusHead (RFC 7845).
  - Other content is not malformed: clients show it as audio they can't read, to save. Received audio is saved as it came; it plays only when asked for, never by itself.
- **Voice** (0x54): a voice coded by [VOICE](https://github.com/xdsopl/voice) v2, the bytes as its encoder writes them, nothing in front: a few hundred to a few thousand bits per second of speech, up to 60 seconds, which no other format here reaches. The stream has no header of its own, so the type says what it is; a later VOICE version that decodes differently gets a type of its own, as a decoder can take a voice of another version for its own and make loud noise of it. Any first bytes of a coded voice are what an encoder at a lower bitrate writes, so a sender picks its bitrate by cutting. Bytes its decoder refuses are not malformed: clients show them as a voice they can't play, to save. A voice plays only when asked for, never by itself, and is saved as .voice. **Voice-v1** (0x53), the same by VOICE v1, came before: clients still decode it but code none, and code it anew as v2 before they save it, in at most as many bytes, which the client says, or save it as it came, as .v1.voice, where that fails, until Rattlechan v1 is released, which leaves it out. Its type isn't used again.
- **Picture** (0x51): a PNG, JPEG, GIF, WebP, JPEG XL, AVIF or PHOTO picture or animation, its format told by its first bytes, never declared, as for Avatar. Other content is not malformed: clients show it as a picture they can't read, to save.
  - **PHOTO**: a photo coded by [PHOTO](https://github.com/xdsopl/photo) v3, the bytes as its encoder writes them: "B5" for gray or "B6" for colour, its width and its height, each minus one as a u16, then the coded bit planes. Its encoder takes 8 to 16384 pixels a side and at most 2^25 in all; other bytes starting "B5" or "B6" are not a PHOTO. Any first bytes of it that hold its header and its root image, about 16 bytes, are what its encoder writes for fewer bytes, a smaller or blurrier picture, so a sender picks its size by cutting. It never moves. Browsers don't decode it, so clients do, and save it either as it came, as .photo, or as a PNG that galleries show, with the PHOTO's bytes as they came in a private chunk phTO right after IHDR, as Assempix does; the PNG is named by the hash of the PHOTO. A client given such a PNG to send sends the PHOTO in it, not the PNG, so passing a picture on never codes it anew. PHOTO v1 and v2 are coded anew as v3 before they are saved, in as many bytes, which the client says, and never taken from a PNG. A later PHOTO version that decodes differently starts with other letters. PHOTO v1, with "F5" and "F6" in their place, and v2, with "A5" and "A6", the rest alike, came before: clients still decode them but make none, until Rattlechan v1 is released, which leaves them out.
- **Picture-Text** (0x55): text drawn over the Picture before it in the same Post, with only other Picture-Texts, Picture-Captions and Picture-Stickers between them, so a few bytes put sharp text on a small picture, in any language, and the picture itself stays as it was. A Post may have several per Picture, stickers among them, later ones drawn over earlier ones; clients draw at least the first 16. One without a Picture before it is shown as text.
  - **Place:** x and y, each 0 to 254, 255 counting as 254: how much of the room that the picture leaves beside the text is to its left, and above it, in 1/254. So 0 is at the left or top edge, 127 centred and 254 at the right or bottom edge, and the text never reaches beyond the picture. The text is what its letters cover, along its lines and across them from the first line's tallest letter to the last line's deepest, not the empty room that letters and lines have around them, so small letters are centred and reach the edges as well as capitals. A margin of a tenth of the font size on every side counts as part of the text, for its halo; text that leaves no room is centred. For turned text, this is about the upright box around it as it is turned.
  - **Length:** that of its longest line, as its letters cover it, in 1/255 of the picture's width, or of its height when it runs down or up, 0 counting as 1. It sets the font size, as fonts differ from device to device, so the text covers the same part of the picture everywhere. Text that with its margin would not fit into the picture, turned as it is, is made smaller until it does. Lines are 1.15 font sizes apart.
  - **Style:** bits 0–3 are the colour: 0 white FFFFFF, 1 black 000000, 2 yellow FFE000, 3 orange FF8C00, 4 red E01020, 5 pink FF69B4, 6 green 20C030, 7 blue 2060FF, 8 gray 909090, 9 brown 8B4A20, 10 purple 9030C0, 11 cyan 00D0F0, 12 lime A0FF20, 13 maroon 800020, 14 navy 102070, 15 peach FFD0A0. Bits 4–5 are the direction: 0 horizontal, 1 down, 2 up; 3 is reserved and counts as 0. Bits 6–7 are reserved, for fonts say: senders set them to 0, receivers ignore them. The font is a bold sans-serif of the device, its lines centred, with a halo around the letters: white around black, red, blue, brown, purple, maroon and navy, black around the others.
  - **Down:** the text runs from top to bottom, its lines as columns from right to left, or from left to right when it has Mongolian or Phags-pa letters. Chinese, Japanese, Korean and Yi characters and emoji stand upright, one font size each; everything else is turned a quarter clockwise, to be read with the head tilted to the right.
  - **Up:** the text runs from bottom to top, all of it turned a quarter anticlockwise, its lines as columns from left to right, to be read with the head tilted to the left.
  - **Turn:** the text, laid out as its direction says, is turned around its centre, in 1/256 of a turn clockwise.
  - **Text:** one Text record in any text encoding, at most 254 bytes, ending where the Picture-Text ends; anything else there is malformed. Line feeds break lines. It isn't the Post's text, of which there is still at most one.
- **Picture-Caption** (0x56): text beside the Picture before it, found as for Picture-Text, shown as any text is, whether the picture is drawn or not; it says what the picture shows, for those who can't see it too. Style bits 0–1 are the side: 0 below, 1 above, 2 left, 3 right, never turned round for a language. Bits 2–3 are the direction, as for Picture-Text. Bits 4–5 align its lines, in the direction they are read: 0 at the start, 1 centred, 2 at the end; 3 is reserved and counts as 0. Bits 6–7 are reserved as there. Then one Text record of any length, ending where the Picture-Caption ends; anything else there is malformed. Several on one side follow each other, as for two languages. One without a Picture before it is shown as text.
- **Picture-Sticker** (0x98): a shape drawn over the Picture before it, found as for Picture-Text, that points at a place in it. x and y are that place, in 1/255 of the picture's width from its left edge and of its height from its top edge.
  - **Shape:** 0 circle, 1 arrow, 2 bent arrow, 3 arrow with a loop, 4 box, 5 cross, 6 tick, 7 crosshair, 8 underline, 9 question mark, 10 exclamation mark, 11 star, 12 heart, 13 speech bubble, 14 thought bubble, 15 shouting bubble, 16 impact burst, 17 skull, 18 drop of sweat, 19 anger vein, 20 flare, 21 sparkles, 22 fire, 23 shaking lines, 24 thumb up, 25 thumb down, 26 light bulb, 27 broken heart, 28 clown's nose, 29 crown, 30 tombstone with RIP, 31 buffering (a ring of growing dots that never turns), 32 trash can, 33 sleeping (three Z), 34 sunglasses. All others are reserved and drawn as a circle, so the place is still marked.
  - **Size:** bits 0–3 plus one, in 1/16 of the picture's shorter side. An arrow is as long as the size and its tip is at the place. A bubble is, with its tail, as high as the size and up to one and a half times as wide, the tip of its tail is at the place and the bubble above it, to its right. A flare is three times as long as the size. The others are as large as the size, on their longer side, and all but arrows and bubbles are centred on the place.
  - **Inside:** shapes with an inside, from 13 on, are filled with white, or with black when their colour is white; the sparkles, the fire and the light bulb, which glow, always with white, the broken heart, the clown's nose and the sunglasses with their own colour. The plain shapes 0 to 12 are not filled. Bubbles and the burst are drawn under everything else over the picture, whatever the order, so that text can be put on them.
  - **Style:** bits 0–3 are the colour, with its halo, as for Picture-Text. Bit 4 mirrors the shape left to right before it is turned; an unmirrored bent arrow comes from the right.
  - **Turn:** the last byte turns the shape around the place, in 1/256 of a turn clockwise. Unturned, arrows point up, bubbles are above the place and the others stand upright.
  - Bits 4–7 of the size and bits 5–7 of the style are reserved: senders set them to 0, receivers ignore them.
  - Clients draw the shapes as if by hand, with a round pen, in any hand they like. Only the flare is light: a beam with a glow and rays in its colour, white where it is hottest, that fades into the picture, without a pen's line or a halo; like everything else, it never moves or flickers. A sticker is never moved, so it may reach beyond the picture, where it is cut off.
- Older clients skip all three and show the picture alone, so what must be understood belongs in the Post's text.
- **Avatar (0x52):** a PNG, JPEG, GIF, WebP, JPEG XL, AVIF or PHOTO picture or animation for the signer's key, sent now and then, not with every post. Its format is told by its first bytes, never declared. It has 16384 to 262144 pixels, as many as 128x128 to 512x512, its longer side at most twice its shorter one (2:1 or 1:2 at most), and at most 8192 bytes, all read from the header before anything is decoded; the size of a GIF is its logical screen and that of a WebP with a VP8X chunk its canvas, whatever its frames, and that of a JPEG XL its size header, width and height swapped when its orientation (5 to 8) turns it a quarter, as decoders show it, and that of an AVIF the image spatial extents (ispe) of its primary item, width and height swapped when its rotation (irot) turns it a quarter, a clean aperture (clap) left out, and that of a PHOTO its header. Clients ignore any other Avatar (logged, never learned, never precious, not malformed) and send none. Honoured anywhere inside Signed, bare, in a Bundle or as a post part, for the innermost signer's key, whose fingerprint identifies the avatar; outside Signed it is only logged, since without a key there is no one to attach it to. The client keeps one avatar per key, the one from the newest post, and draws it beside every post that key signs once the user trusts the key, whole and fitted into its place, never cropped, so any shape within the limits shows as its sender made it; until then, it draws an identicon from the key's fingerprint.
- **MIME escape** (0xEF): everything else, `type/subtype` zero-terminated, then the content. The type is lowercase ASCII as in RFC 6838: type/subtype only, letters, digits and ! # $ & - ^ _ . +, each half at most 127 characters, no parameters. Then a zero-terminated file name, possibly empty: lowercase a–z, digits, ".", "-" and "_", at most 64 characters, not starting with "." and without "..". Anything else in the type or the name is malformed.


## Identity, hashing and signatures

All message hashes are BLAKE2s-256: post IDs and Request-Post; Keyed tags are BLAKE2s-128 in keyed mode. BLAKE2b exists only inside CRYPTO's signature scheme. Protocol hashes start with CONTEXT and a tag byte (0x00 unsigned post ID, 0x01 signed post ID, 0x02 Keyed), so a future version can change them and the three never collide. Media files are hashed plain, without context, so the value matches standard BLAKE2s-256 tools; it names files on "Save as".

| Post inside | Post ID | In the tree |
|---|---|---|
| Signed | BLAKE2s-256(CONTEXT ‖ 0x01 ‖ signer key ‖ Post record) | yes |
| Keyed | BLAKE2s-256(CONTEXT ‖ 0x00 ‖ Post record) | no, owner's inbox only |
| neither | none | no, logged only |

- **The ID covers only the Post record** (type, length and content), never the wrappers around it, so bundling, prefixes and resending never change it.
- **Nested signatures:** the ID uses the innermost signer, the author.
- **Never hash a signature** into an ID. CRYPTO rejects non-canonical S, but a signer can still sign the same post twice with different signatures.
- **Signatures** are Ed25519 with BLAKE2b-512 in place of SHA-512, as implemented by CRYPTO; not compatible with RFC 8032 libraries. They cover `CONTEXT ‖ inner bytes` with CONTEXT = the ASCII string "Rattlechan-v0" followed by a zero byte, so a signature made with the same key for another purpose is never valid here.
- **The public key is always sent** with a signature. Allow and deny lists are direct key lookups.
- **HYDRA roots are never IDs.** A root identifies one encoding, not the post.
- **In text,** humans link posts with short hex prefixes, like git hashes; the GUI resolves them and shows candidates when ambiguous. Protocol fields always carry the full 32 bytes.

## Fragments

A Fragment record holds exactly one [HYDRA](https://github.com/xdsopl/hydra) block, and its record length is the block length. HYDRA's README is the reference for the block format; this is what the protocol relies on.

```
block := header[4] payload proof[height × hlen] root[hlen]
header (u32 LE): bit 31 hash flag (16/32 bytes), bit 30 reserved,
                 bits 29–26 height−1, bits 25–16 K−1, bits 15–0 index
```

- **Used for** payloads too big for one frame, or split into short transmissions to respect airtime limits. Smaller posts go as plain records.
- **Sharing frames.** A fragment is only as long as it needs to be (`block_length`); the rest of the frame can carry other records.
- **The reassembled payload** is an ordinary record stream of at most 2²³ bytes; its zero padding parses as the end. It never holds Fragments itself: a Fragment in it is malformed.
- **A week at most.** A set that hasn't decoded waits at most 7 days from the arrival of its first block; a block arriving later starts a new set, and a station stops asking for the old one. Roots are short-lived names: senders use 16-byte roots, and this keeps blocks with colliding roots from mixing over a long time. A set that decoded is untouched: its post or Avatar is protected by its own signature and 32-byte post ID, never by the root, and its frames stay as long as their tier keeps them.
- **Limits:** N = 2^height with height 1–16, so N ≤ 65536; K ≤ 1024, K ≤ N, index < N, and a block is at most 8192 bytes. Senders should use N ≥ 16 × next power of two of K, so independent relays rarely send the same block.
- **Checks before HYDRA:** a block with header bit 30 set, breaking the limits, or shorter than its header, proof, root and 4 bytes of payload, is malformed.
- **HYDRA's check:** a block that fails `verify_block` (a wrong proof, non-zero padding) is malformed too, and drops the frame.
- **Integrity:** every block carries a Merkle proof, so no one can corrupt a message; forged blocks fail or form their own root.
- **Receivers** need any K valid blocks. K blocks with proofs are the complete state.
- **Relays** decode, call `regenerate_tree` and send blocks only if the rebuilt root matches; otherwise they keep and send nothing.
- **Random indices.** Senders send blocks at random indices of the N, the first transmission too, so stations sending one set never follow the same order and rarely repeat each other.
- **Sending a set again,** its author or a relay sends new blocks: random indices the station holds none of, neither received nor sent, never the ones it has. Blocks a listener already has don't help it, while any new block does. The root and the post ID stay the same, so the blocks join sets still waiting; how many to send is up to the sender.
- **Storage:** stations keep the K fragment frames, not a decoded copy. At startup the tree lists fragmented posts and decodes them when opened.

## Parsing and error handling

Malformed data drops the whole frame, since it usually means corruption; unknown but well-formed data is skipped or dropped narrowly.

| Condition | Action |
|---|---|
| Length or fixed-size record runs past its container, long length form below 255 | drop the frame |
| Unknown prefix or core type, or 0xFF | drop the frame |
| Prefix order violated, duplicate field, prefix with no record after it (or only an empty Bundle), any To prefix applying to a Reply (directly or through a Bundle) | drop the frame |
| Invalid UTF-8 in any Text-UTF-8 record, invalid or too long SCSU in any Text-SCSU record, invalid base-40 value, empty call sign | drop the frame |
| Subject, From-Name, To-Name or To-Group-Name of more than 254 bytes | drop the frame |
| 0x00 inside a record | drop the frame |
| Unknown optional type (0x30–0xEF), by its length or, in 0x80–0xBF, by its block's size | skip the record |
| Unknown must-understand type (0xF0–0xFE) | drop the innermost enclosing record, usually the Post; directly in Signed, the whole Signed; at the top level, the frame |
| Signed records larger than 2²³ − 14 bytes | drop the frame |
| Fragment breaking the limits or failing `verify_block`, Fragment inside a reassembled payload | drop the frame |
| Signature check fails | drop the frame |
| Client without CRYPTO | parse Signed contents, show as unverified, keep out of the tree |
| Post without parts | drop the post |
| Timestamp in the future beyond clock drift | keep; show the arrival time with a note |

For fragmented posts, “the frame” means the reassembled payload. Posts from the past are normal (bundling, relays, resends) and are never flagged.

## Pings

A ping is a ROBUSTO frame without payload: only the call sign of its preamble and a value from 0 to 31, about half a second long. Its values mean what ROBUSTO assigns them:

| Value | Meaning |
|---|---|
| 0 | A normal ping, to be ignored: it only says who is on the air. |
| 1 | A request: every station that hears it answers with a pong, a ping 0 of its own call sign. |
| 31 | A distress signal: the station runs out of memory for lack of airtime. |

The other values are unassigned. Pings are for the stations that hear them and are never repeated.

A pong answers one request. The client leaves it to the operator, per request: send it at once, a transmission of its own after listening before talk, or collect it, to go out seamlessly after the frames of the next transmission of collected posts. Several requests collected before that are answered by one pong.

## Repeaters

A repeater, such as ROBUSTO's `repeat` on a Raspberry Pi between a receiver and a transmitter, decodes every frame and, once the channel was free for a while (half a second by default), sends it again as it came: the same mode, call sign and payload, with the seed values it received. It knows nothing of these records, so signatures, post IDs and Fragments pass unchanged, and a repeated frame is the same bytes as the original. Stations keep a post once by its ID, so hearing a frame twice, directly and through the repeater, costs nothing but the airtime.

- **Seamless:** the frames of one transmission go out back to back, after a long leading noise (8 symbols, about 1.1 s, by default) for VOX and squelch.
- **Not repeated:** frames of the repeater's own call sign, a frame heard or repeated within the hold time (a minute by default, by call sign, mode and payload), and pings, ever. A ping 1 gets a pong of the repeater's call sign, which also identifies it; it may also identify itself with a ping 0 at the end of a transmission, at most every 10 minutes by default.
- **Out of airtime:** frames wait in a fixed memory budget (16 MiB by default). One that doesn't fit is dropped, and the repeater sends a ping 31 of its own call sign right away, at most once a minute. A dropped frame isn't remembered, so it is repeated when sent again once there is room.

## Client policy

None of this is part of the format; it is what a good client does by default, and every station may choose differently.

| Setting | Who uses it |
|---|---|
| Show posts from untrusted keys (faceless, collapsed or hidden) | every user |
| Relay posts from untrusted keys | relay operators |
| Allow and deny lists of keys, for showing and for relaying | both |
| Max K, max N, max post size, max Signed nesting | the client, from available memory and CPU |

- **Keys:** generated quietly on first start; signing can be turned off.
- **Listen before talk:** a listening station checks the channel before each transmission and waits while it is busy: while it receives a Rattlechan frame, to the end the mode in its preamble tells, and while the power in the modem's band rises over a reference band just above it, or over the quiet level, against the lowest of the last minute, or the band turns less flat than noise, as with tones and speech, against the flattest of the last minute. It waits a random time, at least a second and longer with each busy check, so stations waiting for the same channel rarely start together, and starts once the channel has been free for a moment. The operator can always send at once; a station not listening can't check.
- **Repeating board Topics:** a station that tunes in later misses the Topics that started the threads on a board, and their Replies have no parent there. Stations repeat Topics on boards (to everyone or a group name, never direct ones) as they came, their Signed record unchanged, so signature and post ID stay and the board rebuilds itself at the stations that missed them. By default only Topics signed by trusted keys, of threads with activity in the last week, in the spare room of transmissions the operator makes anyway, the one sent longest ago first, so repeating costs no airtime. A client may also send them by themselves once the channel has been quiet for a while (listen before talk), but only when the operator turns that on, rarely, briefly and identified by a call sign: automatic transmission is regulated, and the operator answers for it. A Topic with the same subject is a different post and starts another thread: posts never merge by subject, which anyone could choose.
- **Content guideline:** up to 1 MiB per post, at most one text, up to four heavy parts (pictures, PDFs) or one audio, voice or video; combinations like an animated picture with Codec2 audio are fine. Show the first few parts and collapse the rest.
- **Decoding bombs:** read image dimensions and audio or video length from headers before decoding, and refuse implausible sizes. Pictures larger than 4096 pixels on a side, and a PHOTO of more than 4194304 pixels (2048x2048), whose decoder takes far more memory a pixel, are drawn only after warning the user, with the memory decoding takes: a small file can hold a picture of gigabytes. Clients should decode a PHOTO to at most 4194304 pixels, leaving out its finer levels, so a larger one is shown with its width and height halved until it has no more.
- **Downloads:** “Save as” is offered directly only for files in posts signed by a trusted key. For anything else, the user has to go through deliberate extra steps first: two questions, the second naming the file and its size. Names and MIME types prove nothing about a file's content. A content type without a well-known extension saves as .bin, so no type makes a file look like a program.
- **Names and avatars are earned:** a key's From-Call, From-Name and Avatar, learned from its signed Topics, Replies and Avatar posts, are shown on its posts only once the user trusts that key. Until then, the client shows an identicon and a short hash of the key. Throwaway keys work, but stay faceless until someone trusts them. From prefixes are only believed on posts signed by a trusted key: anyone can put someone else's name or call sign there. Unsigned bare records are the exception: their From-Call and From-Name are shown marked as unverified, so simple sensors and experiments work. Readings that need to be trusted are signed.
- **Revocations:** when the client generates a key, it also signs both revocations for it and prints them as two QR codes with hex: “retired”, for family or friends to send when the operator becomes a silent key, and “compromised”, for the operator to send when the key is lost or stolen. Each carries a note asking whoever finds it to scan and send it. A revocation works from the station's own arrival time, never the author's timestamps, which a thief can backdate. Retired: posts that arrived before stay as they are, with name and avatar; later ones are marked as signed by a retired key. Compromised: every post by the key loses trust, name and avatar; posts that arrived before are kept but marked, since nobody can tell which the thief wrote, while those arriving after are no longer precious. A revoked key of the station's own signs nothing new, and a revocation the station sends counts once it went out. Stations keep revocations forever, exempt from the byte budgets, but only verified ones of keys the user trusts: anyone can make throwaway keys and revoke them, so other revocations are ordinary frames in the logged tier. If the user trusts such a key later, its revocation takes effect then, from the arrival of its frame, and the client says so before the user confirms. Relays repeat the kept ones now and then: a station sends them all at once when asked, as many per frame as fit, and otherwise puts them in the zero padding its own frames carry anyway, the one sent longest ago first, so repeating them costs no airtime; a key's retired one goes no more once its compromised one is kept. A new key may sign a Topic claiming to replace an old one; the user confirms that by hand, never automatically.
- **Sensor setup:** the owner creates a signed Topic for the sensor (“Garden weather”) and loads the sensor with that Topic's post ID and a fresh secret. The sensor never makes a Topic and holds no signing key: it only sends Keyed Replies to that Topic, each with its own timestamp, so it needs a clock (RTC or GPS). Everyone sees the signed Topic in the tree; only the owner sees the readings, each marked verified, in their inbox and under that Topic.
- **Storage:** keep the last frames as received, bounded by bytes, not by count, in two tiers with a budget each (100 MiB by default), so a station spamming changing frames only evicts other logged frames. The precious tier holds frames with a post or an Avatar signed by a trusted key, the station's own frames and Keyed posts verified with one of the owner's secrets. The logged tier holds everything else, including posts to the user's key from keys not yet trusted; a budget of 0 keeps none of it. Fragment frames wait in the logged tier and move up together once their payload decodes and turns out precious. Trusting a key moves the frames of its posts up; distrusting it moves them down, unless something else in them is precious. Never re-encode a post from parsed data; forward the stored bytes. Each new post signed by a key pushes the frames holding that key's current Avatar to the front again, so an avatar lives as long as its key keeps posting and fades out once the key falls silent.
- **Sending:** the operator collects posts up to an airtime budget and sends them in one go. The client picks plain records or HYDRA, signing, bundling and the text encoding.
- **Ordering:** sort threads by arrival time; both clocks can be wrong.
- **Direct conversations:** by default, show only Replies signed by the Topic's author or its recipient; anyone may reply, but strangers stay hidden unless the user opens them. Reliable only for To-Key Topics, where both keys are known. For To-Call or To-Name the recipient's key is unknown until they answer, so the client trusts the first key that replies, and a stranger could take that place: start undisturbed conversations with To-Key. This keeps a conversation tidy; it is not privacy, since everyone in range receives every post.
- **Requests** may be ignored, e.g. when they look like spam; a responder may answer only signed requests from trusted keys. Answer the same request at most once in a while (an hour, say), so a replayed request doesn't make the station transmit again.
