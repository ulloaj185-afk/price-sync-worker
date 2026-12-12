const fs = require('fs');
const path = require('path');

async function run() {
  const productos = [];

  // 1. Aquí va tu lógica para consultar La Sirena, Mercajumbo y Bravo
  // productos.push({ tienda: "La Sirena", producto: "Ejemplo", precio: 150, barcode: "123" });

  // 2. Leer las 5 tiendas de Instagram desde el CSV de Google Sheets
  const csvUrl = process.env.INSTAGRAM_CSV_URL;
  if (csvUrl) {
    const res = await fetch(csvUrl);
    const text = await res.text();
    const rows = text.split('\n').slice(1); // Omitir encabezados

    for (const row of rows) {
      if (!row.trim()) continue;
      const [tienda, producto, precio, barcode, fecha] = row.split(',');
      productos.push({
        tienda: tienda?.trim(),
        producto: producto?.trim(),
        precio: Number(precio?.trim() || 0),
        barcode: barcode?.trim() || '',
        fecha: fecha?.trim() || new Date().toISOString()
      });
    }
  }

  // 3. Guardar latest_prices.json en la raíz del repositorio
  const outputPath = path.join(__dirname, '../../latest_prices.json');
  const payload = {
    updatedAt: new Date().toISOString(),
    total: productos.length,
    items: productos
  };

  fs.writeFileSync(outputPath, JSON.stringify(payload, null, 2));
  console.log(`Guardados ${productos.length} productos en latest_prices.json`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
