'use client';

import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { useAppUi } from '@/components/Providers';

export function AmbientThreeBg() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const { theme } = useAppUi();

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const width = Math.max(el.clientWidth, window.innerWidth);
    const height = Math.max(el.clientHeight, window.innerHeight);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(55, width / height, 0.1, 100);
    camera.position.z = 16;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
    } catch {
      el.dataset.webgl = 'unavailable';
      return;
    }
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    el.appendChild(renderer.domElement);
    el.dataset.webgl = 'ready';

    const accentColor = theme === 'dark' ? 0x10b981 : 0x059669;
    const secondaryColor = theme === 'dark' ? 0x38bdf8 : 0x0284c7;

    const count = 64;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = ((i * 37) % 101 / 100 - 0.5) * 30;
      positions[i * 3 + 1] = ((i * 61) % 103 / 102 - 0.5) * 18;
      positions[i * 3 + 2] = ((i * 43) % 107 / 106 - 0.5) * 12;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    const material = new THREE.PointsMaterial({
      color: accentColor,
      size: 0.08,
      transparent: true,
      opacity: theme === 'dark' ? 0.42 : 0.25,
    });
    const points = new THREE.Points(geometry, material);
    scene.add(points);

    // Soft wireframe icosahedron representing the mesh topology
    const icoGeo = new THREE.IcosahedronGeometry(5.5, 1);
    const icoMat = new THREE.MeshBasicMaterial({
      color: secondaryColor,
      wireframe: true,
      transparent: true,
      opacity: theme === 'dark' ? 0.055 : 0.04,
    });
    const mesh = new THREE.Mesh(icoGeo, icoMat);
    mesh.position.set(5, 1, -4);
    scene.add(mesh);

    let frameId = 0;
    let lastFrameTime = 0;
    const renderFrame = (time: number) => {
      if (!reducedMotion) {
        if (time - lastFrameTime >= 33) {
          points.rotation.y += 0.0005;
          points.rotation.x += 0.0002;
          mesh.rotation.y -= 0.0008;
          mesh.rotation.x += 0.0004;
          renderer.render(scene, camera);
          lastFrameTime = time;
        }
        frameId = requestAnimationFrame(renderFrame);
      } else {
        renderer.render(scene, camera);
      }
    };
    frameId = requestAnimationFrame(renderFrame);

    const onResize = () => {
      const nextWidth = Math.max(el.clientWidth, window.innerWidth);
      const nextHeight = Math.max(el.clientHeight, window.innerHeight);
      camera.aspect = nextWidth / nextHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(nextWidth, nextHeight);
    };
    window.addEventListener('resize', onResize);

    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener('resize', onResize);
      geometry.dispose();
      material.dispose();
      icoGeo.dispose();
      icoMat.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      delete el.dataset.webgl;
    };
  }, [theme]);

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className="absolute inset-0 -z-10 pointer-events-none overflow-hidden"
    />
  );
}
