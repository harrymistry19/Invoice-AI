const sqlite3 = require('sqlite3').verbose();

const db = new sqlite3.Database('./supplier_templates.db');

// Create table if not exists
db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS supplier_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_name TEXT UNIQUE,
      fields TEXT
    )
  `);
});

module.exports = db;