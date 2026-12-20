import { Stack } from 'expo-router';
import { SQLiteProvider, type SQLiteDatabase } from 'expo-sqlite';
import { SCHEMA_SQL } from '../db/schema';
import { seedInitialCourseIfEmpty } from '../db/seedAsir';

async function initDatabase(db: SQLiteDatabase) {
  await db.execAsync(SCHEMA_SQL);
  await seedInitialCourseIfEmpty(db);
}

export default function RootLayout() {
  return (
    <SQLiteProvider databaseName="control_faltas.db" onInit={initDatabase}>
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen
          name="modulo/[id]"
          options={{
            headerShown: true,
            title: 'Faltas del módulo',
            headerBackTitle: 'Resumen',
          }}
        />
      </Stack>
    </SQLiteProvider>
  );
}