const db = require('./db');

// 🔍 Extract fields
function extractFieldsWithValues(data) {
  const fields = new Set();

  function recurse(obj, parent = "") {
    for (let key in obj) {
      const value = obj[key];

      // 🧠 Create unique key
      const newKey = parent ? `${parent}_${key}` : key;

      if (Array.isArray(value)) {
        // ✅ Handle ITEMS array properly
        if (value.length > 0) {
          value.forEach((item, index) => {
            if (typeof item === "object") {
              recurse(item, `${newKey}`);
            }
          });
        }
      } else if (value && typeof value === "object") {
        recurse(value, newKey);
      } else if (value !== null && value !== "" && value !== undefined) {
        fields.add(newKey);
      }
    }
  }

  recurse(data);
  return Array.from(fields);
}

// 🧠 Main function
// Extracts fields that HAVE values (for first-time template creation)
function extractFieldsWithValues(data) {
  const fields = new Set();

  function recurse(obj, parent = "") {
    for (let key in obj) {
      const value = obj[key];
      const newKey = parent ? `${parent}_${key}` : key;

      if (Array.isArray(value)) {
        if (value.length > 0) {
          value.forEach((item) => {
            if (typeof item === "object") recurse(item, newKey);
          });
        }
      } else if (value && typeof value === "object") {
        recurse(value, newKey);
      } else if (value !== null && value !== "" && value !== undefined) {
        fields.add(newKey);
      }
    }
  }

  recurse(data);
  return Array.from(fields);
}

// Extracts ALL fields from result regardless of null/empty
// Used to catch fields that were null on first extraction but present in schema
function extractAllFields(data) {
  const fields = new Set();

  function recurse(obj, parent = "") {
    for (let key in obj) {
      const value = obj[key];
      const newKey = parent ? `${parent}_${key}` : key;

      if (Array.isArray(value)) {
        if (value.length > 0) {
          value.forEach((item) => {
            if (typeof item === "object") recurse(item, newKey);
          });
        }
      } else if (value && typeof value === "object") {
        recurse(value, newKey);
      } else {
        // Include even null/empty fields — they are valid fields for this company
        fields.add(newKey);
      }
    }
  }

  recurse(data);
  return Array.from(fields);
}

function updateDatabaseTemplate(jsonData) {
  return new Promise((resolve, reject) => {
    const companyName = jsonData?.company_details?.name?.toLowerCase()?.trim();
    if (!companyName) return resolve();

    // For new company → only save fields that have values
    // For existing company → merge ALL fields from new extraction (including nulls)
    // so that fields missing from first run get added over time
    const newFieldsWithValues = extractFieldsWithValues(jsonData);
    const allNewFields        = extractAllFields(jsonData);

    db.get(
      `SELECT * FROM supplier_templates WHERE company_name = ?`,
      [companyName],
      (err, row) => {
        if (err) return reject(err);

        if (!row) {
          // 🆕 New company — save only fields with actual values
          db.run(
            `INSERT INTO supplier_templates (company_name, fields) VALUES (?, ?)`,
            [companyName, newFieldsWithValues.join(', ')],
            (err) => {
              if (err) return reject(err);
              console.log("📦 New supplier added to DB");
              resolve();
            }
          );
        } else {
          // 🔁 Existing company — merge existing DB fields + all fields from new extraction
          const existingFields = row.fields
            ? row.fields.split(',').map(f => f.trim()).filter(Boolean)
            : [];

          // Merge: existing + fields with values + all fields from new run
          const merged = new Set([...existingFields, ...newFieldsWithValues, ...allNewFields]);

          db.run(
            `UPDATE supplier_templates SET fields = ? WHERE company_name = ?`,
            [Array.from(merged).sort().join(', '), companyName],
            (err) => {
              if (err) return reject(err);
              console.log("🔄 Supplier template updated in DB");
              resolve();
            }
          );
        }
      }
    );
  });
}

function getTemplateFields(companyName) {
  return new Promise((resolve, reject) => {
    db.get(
      `SELECT fields FROM supplier_templates WHERE company_name = ?`,
      [companyName],
      (err, row) => {
        if (err) return reject(err);
        if (!row) return resolve(null); // unknown company
        const fields = row.fields.split(',').map(f => f.trim()).filter(Boolean);
        resolve(fields.length > 0 ? fields : null);
      }
    );
  });
}

module.exports = { updateDatabaseTemplate, getTemplateFields };