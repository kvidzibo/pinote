// Makes it about noon for a suite and its app, whenever they run: headings and times depend on the day, which could
// change meanwhile. Imported before any date is read.
const ahead = 12 - new Date().getUTCHours();
process.env.TZ = `Etc/GMT${ahead > 0 ? '-' : '+'}${Math.abs(ahead)}`;
