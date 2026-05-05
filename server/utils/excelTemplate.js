const XLSX = require('xlsx');
const fs = require('fs');

const FILE_PATH = './supplier_templates.xlsx';
const TEMP_FILE = './supplier_templates_temp.xlsx';

// 🔍 Extract fields with values
function extractFieldsWithValues(data) {
  const fields = new Set();

  function recurse(obj) {
    for (let key in obj) {
      const value = obj[key];

      if (value && typeof value === 'object' && !Array.isArray(value)) {
        recurse(value);
      } else if (value !== null && value !== "" && value !== undefined) {
        fields.add(key);
      }
    }
  }

  recurse(data);
  return Array.from(fields);
}

// 🛡️ Safe write with retry (handles Excel open issue)
async function safeWriteExcel(workbook) {
  try {
    // Step 1: write to temp file
    XLSX.writeFile(workbook, TEMP_FILE);

    // Step 2: replace original
    fs.copyFileSync(TEMP_FILE, FILE_PATH);

    // Step 3: delete temp
    fs.unlinkSync(TEMP_FILE);

    console.log("📊 Template updated successfully");

  } catch (err) {
    console.warn("⚠ Excel is open. Retrying in 5 seconds...");

    setTimeout(() => {
      try {
        XLSX.writeFile(workbook, TEMP_FILE);
        fs.copyFileSync(TEMP_FILE, FILE_PATH);
        fs.unlinkSync(TEMP_FILE);
        console.log("✅ Retry success: Excel updated");
      } catch (e) {
        console.warn("❌ Retry failed. Skipping this update.");
      }
    }, 5000);
  }
}

// 🧠 Main function
async function updateExcelTemplate(jsonData) {
  try {
    const companyName = jsonData?.company_details?.name?.toLowerCase()?.trim();

    if (!companyName) return;

    const newFields = extractFieldsWithValues(jsonData);

    let data = [];

    // 📖 Read file if exists
    if (fs.existsSync(FILE_PATH)) {
      const workbook = XLSX.readFile(FILE_PATH);
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      data = XLSX.utils.sheet_to_json(sheet);
    }

    // 🔍 Find company
    let existingRow = data.find(row => row.company_name === companyName);

    if (!existingRow) {
      // 🆕 New company
      data.push({
        id: data.length + 1,
        company_name: companyName,
        fields: newFields.join(', ')
      });
    } else {
      // 🔁 Existing company → merge fields (NO deletion)
      const existingFields = existingRow.fields
        ? existingRow.fields.split(',').map(f => f.trim())
        : [];

      const merged = new Set([...existingFields, ...newFields]);

      existingRow.fields = Array.from(merged).join(', ');
    }

    // 📝 Convert to sheet
    const newSheet = XLSX.utils.json_to_sheet(data);
    const newWorkbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(newWorkbook, newSheet, 'Templates');

    // 🛡️ Safe write (no crash even if Excel open)
    await safeWriteExcel(newWorkbook);

  } catch (error) {
    console.warn("❌ Template update error:", error.message);
  }
}

module.exports = { updateExcelTemplate };