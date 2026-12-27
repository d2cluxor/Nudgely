import { Redirect } from 'expo-router';
import { Guard } from '../components/Guard';

export default function Index() {
  return (
    <Guard>
      <Redirect href="/home" />
    </Guard>
  );
}
